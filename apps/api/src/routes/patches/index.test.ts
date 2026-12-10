import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

import { patchRoutes } from './index';

const ACCESSIBLE_ORG_ID = '11111111-1111-1111-1111-111111111111';
const BLOCKED_ORG_ID = '22222222-2222-2222-2222-222222222222';
const USER_ID = '33333333-3333-3333-3333-333333333333';
const PARTNER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab';

const DEVICE_A = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const DEVICE_B = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const DEVICE_C = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const DEVICE_D = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
const PATCH_ID = '44444444-4444-4444-4444-444444444444';
const RING_ID = '55555555-5555-4555-8555-555555555555';
const REPORT_SITE_A = '66666666-6666-4666-8666-666666666666';
const REPORT_SITE_B = '77777777-7777-4777-8777-777777777777';

const mockAuthState = vi.hoisted(() => ({
  allowedSiteIds: undefined as string[] | undefined,
  scope: 'organization' as 'organization' | 'partner' | 'system',
  orgId: '11111111-1111-1111-1111-111111111111' as string | null,
  partnerId: null as string | null,
  partnerOrgAccess: null as 'all' | 'selected' | 'none' | null,
  accessibleOrgIds: ['11111111-1111-1111-1111-111111111111'] as string[] | null,
  permissions: [
    { resource: '*', action: '*' }
  ] as Array<{ resource: string; action: string }>
}));

const reportAuthorityState = vi.hoisted(() => ({
  result: {
    ok: true as const,
    authority: {
      principalKind: 'user' as const,
      scope: {
        version: 1 as const,
        kind: 'restricted' as const,
        orgId: '11111111-1111-1111-1111-111111111111',
        siteIds: ['66666666-6666-4666-8666-666666666666'],
      },
      principalUserId: '33333333-3333-3333-3333-333333333333',
      capturedAt: new Date('2026-09-06T12:00:00Z'),
      fingerprint: 'a'.repeat(64),
    },
  } as any,
}));

vi.mock('drizzle-orm', () => {
  const sql = ((strings: TemplateStringsArray, ...values: unknown[]) => ({ strings, values })) as unknown;

  return {
    and: (...conditions: unknown[]) => ({ op: 'and', conditions }),
    eq: (left: unknown, right: unknown) => ({ op: 'eq', left, right }),
    inArray: (left: unknown, right: unknown) => ({ op: 'inArray', left, right }),
    asc: (value: unknown) => ({ op: 'asc', value }),
    desc: (value: unknown) => ({ op: 'desc', value }),
    sql
  };
});

vi.mock('../../db', () => ({
  // readOwnPartnerAxisRows (db/partnerAxisRead.ts) reads the ambient context to
  // decide whether a patch_approvals read can run on the request's own
  // connection (#7663). Default: no ambient context → the system escape.
  getCurrentDbAccessContext: vi.fn(() => undefined),
  withDbTransaction: (fn: () => Promise<unknown>) => fn(),
  runOutsideDbContext: vi.fn((fn) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    execute: vi.fn().mockResolvedValue(undefined),
    update: vi.fn(),
    delete: vi.fn(),
  }
}));

vi.mock('../../db/schema', () => ({
  patches: {
    id: 'patches.id',
    source: 'patches.source',
    externalId: 'patches.externalId',
    title: 'patches.title',
    version: 'patches.version',
    severity: 'patches.severity',
    category: 'patches.category',
    osTypes: 'patches.osTypes',
    releaseDate: 'patches.releaseDate',
    requiresReboot: 'patches.requiresReboot',
    downloadSizeMb: 'patches.downloadSizeMb',
    createdAt: 'patches.createdAt'
  },
  devices: {
    id: 'devices.id',
    orgId: 'devices.orgId',
    osType: 'devices.osType'
  },
  devicePatches: {
    id: 'devicePatches.id',
    deviceId: 'devicePatches.deviceId',
    orgId: 'devicePatches.orgId',
    patchId: 'devicePatches.patchId',
    status: 'devicePatches.status',
    reportedSeverity: 'devicePatches.reportedSeverity',
    reportedCategory: 'devicePatches.reportedCategory',
    lastCheckedAt: 'devicePatches.lastCheckedAt'
  },
  patchApprovals: {
    partnerId: 'patchApprovals.partnerId',
    patchId: 'patchApprovals.patchId',
    ringId: 'patchApprovals.ringId',
    status: 'patchApprovals.status',
    createdAt: 'patchApprovals.createdAt'
  },
  patchPolicies: {
    id: 'patchPolicies.id',
    partnerId: 'patchPolicies.partnerId'
  },
  organizations: {
    id: 'organizations.id',
    partnerId: 'organizations.partnerId',
  },
  patchJobs: {
    orgId: 'patchJobs.orgId',
    status: 'patchJobs.status',
    createdAt: 'patchJobs.createdAt'
  },
  patchComplianceReports: {
    id: 'patchComplianceReports.id',
    orgId: 'patchComplianceReports.orgId',
    requestedBy: 'patchComplianceReports.requestedBy',
    status: 'patchComplianceReports.status',
    format: 'patchComplianceReports.format',
    source: 'patchComplianceReports.source',
    severity: 'patchComplianceReports.severity',
    summary: 'patchComplianceReports.summary',
    rowCount: 'patchComplianceReports.rowCount',
    errorMessage: 'patchComplianceReports.errorMessage',
    startedAt: 'patchComplianceReports.startedAt',
    completedAt: 'patchComplianceReports.completedAt',
    createdAt: 'patchComplianceReports.createdAt',
    outputPath: 'patchComplianceReports.outputPath',
    executionScopeVersion: 'patchComplianceReports.executionScopeVersion',
    executionScopeKind: 'patchComplianceReports.executionScopeKind',
    executionScopeSiteIds: 'patchComplianceReports.executionScopeSiteIds',
    executionScopeUserId: 'patchComplianceReports.executionScopeUserId',
    executionScopeFingerprint: 'patchComplianceReports.executionScopeFingerprint',
    executionScopeCapturedAt: 'patchComplianceReports.executionScopeCapturedAt',
    executionScopePrincipalKind: 'patchComplianceReports.executionScopePrincipalKind',
  },
  patchRollbacks: {
    deviceId: 'patchRollbacks.deviceId',
    patchId: 'patchRollbacks.patchId',
    initiatedBy: 'patchRollbacks.initiatedBy',
    status: 'patchRollbacks.status',
    reason: 'patchRollbacks.reason'
  },
  OUTSTANDING_DEVICE_PATCH_STATUSES: ['pending']
}));

// #4223 deployment overlay — real SQL is covered by
// __tests__/integration/patchInstallFailureStatus.integration.test.ts.
vi.mock('../../services/patchInstallFailures', () => ({
  loadPatchInstallFailures: vi.fn(async () => new Map()),
  loadFailedInstallPairs: vi.fn(async () => [])
}));

// #8728 outstanding-device overlay + drill-down — real SQL and scoping are
// covered by __tests__/integration/patchOutstandingDevices.integration.test.ts.
const OUTSTANDING_SCOPE = vi.hoisted(() => [{ op: 'outstandingScope' }]);
vi.mock('../../services/patchOutstandingDevices', () => ({
  resolveOutstandingDeviceScope: vi.fn(() => OUTSTANDING_SCOPE),
  loadOutstandingDeviceCounts: vi.fn(async () => new Map()),
  listOutstandingDevices: vi.fn(async () => ({ visible: true, devices: [], total: 0 }))
}));

// #9387 gap 2 severity provenance — real SQL and scoping are covered by
// __tests__/integration/patchSeveritySource.integration.test.ts.
vi.mock('../../services/patchSeveritySource', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/patchSeveritySource')>()),
  loadCatalogReportedSeverities: vi.fn(async () => new Map())
}));

// W06 image term — real SQL is covered by
// services/workloads/imageCompliance.integration.test.ts; no workload rows here.
vi.mock('../../services/workloads/imageCompliance', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/workloads/imageCompliance')>()),
  containerImageComplianceTerms: vi.fn(async () => new Map())
}));

vi.mock('../../services/commandQueue', () => ({
  queueCommand: vi.fn(),
  queueCommandForExecution: vi.fn()
}));

vi.mock('../../services/auditEvents', () => ({
  writeRouteAudit: vi.fn(),
  writeAuditEvent: vi.fn()
}));

// Only `resolveRequestReportAuthority` is replaced: it is the single helper in
// this module that needs a live database. Every decode / subset / persist call
// below therefore runs the REAL implementation.
//
// A hand-written re-implementation used to stand in for `decodeSiteScope` and
// `isSiteScopeSubset` here, and it had already drifted: its subset check
// returned false for every `legacy_unscoped` candidate, while the real function
// returns TRUE when the current caller is unrestricted (an org-wide reader's
// authority does contain an unknown-scope org-wide row). A route test asserting
// the mock's semantics would have passed while production did the opposite.
vi.mock('../../services/siteScope', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/siteScope')>();
  return {
    ...actual,
    resolveRequestReportAuthority: vi.fn(async () => reportAuthorityState.result),
  };
});

// Approve, decline and defer act only on catalog rows a device in the
// caller's scope reported (catalogVisibility.ts); every id here is one.
vi.mock('./catalogVisibility', () => ({
  visibleCatalogIds: vi.fn(async (_auth: unknown, ids: string[]) => new Set(ids)),
}));

vi.mock('../../jobs/patchComplianceReportWorker', () => ({
  enqueuePatchComplianceReport: vi.fn(async () => ({ enqueued: true, jobId: 'patch-compliance-report:test' }))
}));

vi.mock('../../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    const canAccessOrg = (orgId: string) => {
      if (mockAuthState.accessibleOrgIds === null) {
        return true;
      }
      return mockAuthState.accessibleOrgIds.includes(orgId);
    };

    c.set('auth', {
      user: { id: '33333333-3333-3333-3333-333333333333', email: 'test@example.com', name: 'Test User' },
      token: { sub: '33333333-3333-3333-3333-333333333333', scope: mockAuthState.scope, type: 'access' },
      scope: mockAuthState.scope,
      orgId: mockAuthState.orgId,
      partnerId: mockAuthState.partnerId,
      partnerOrgAccess: mockAuthState.partnerOrgAccess,
      accessibleOrgIds: mockAuthState.accessibleOrgIds,
      allowedSiteIds: mockAuthState.allowedSiteIds,
      canAccessOrg,
      orgCondition: () => ({ op: 'orgCondition' })
    });
    return next();
  }),
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermission: vi.fn((resource: string, action: string) => async (c: any, next: any) => {
    const allowed = mockAuthState.permissions.some((permission) =>
      (permission.resource === resource || permission.resource === '*') &&
      (permission.action === action || permission.action === '*')
    );
    if (!allowed) {
      return c.json({ error: 'Insufficient permissions' }, 403);
    }
    return next();
  }),
  requireMfa: vi.fn(() => async (_c: any, next: any) => next()),
}));

import { db, getCurrentDbAccessContext, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { devicePatches } from '../../db/schema';
import { queueCommandForExecution } from '../../services/commandQueue';
import { enqueuePatchComplianceReport } from '../../jobs/patchComplianceReportWorker';
import { writeRouteAudit } from '../../services/auditEvents';
import { loadPatchInstallFailures } from '../../services/patchInstallFailures';
import {
  listOutstandingDevices,
  loadOutstandingDeviceCounts,
  resolveOutstandingDeviceScope
} from '../../services/patchOutstandingDevices';
import { loadCatalogReportedSeverities } from '../../services/patchSeveritySource';
// Real implementations (the mock above spreads the actual module). Fixtures
// below must therefore carry a fingerprint the real decoder accepts.
import {
  persistedSiteScopeValues,
  siteScopeFingerprint,
  type SiteScopeV1,
} from '../../services/siteScope';

const restrictedReportScope = (orgId: string, siteIds: string[]): SiteScopeV1 =>
  ({ version: 1, kind: 'restricted', orgId, siteIds });

/** The seven persisted execution-scope columns of a user-owned report row. */
function reportScopeColumns(scope: SiteScopeV1, userId: string, capturedAt: Date) {
  return persistedSiteScopeValues({
    principalKind: 'user',
    scope,
    principalUserId: userId,
    capturedAt,
    fingerprint: siteScopeFingerprint(scope),
  });
}

function selectWhereResult(rows: unknown[]) {
  return {
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockResolvedValue(rows)
    })
  };
}

function selectWhereLimitResult(rows: unknown[]) {
  return {
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        limit: vi.fn().mockResolvedValue(rows)
      })
    })
  };
}

function selectLeftJoinWhereResult(rows: unknown[]) {
  return {
    from: vi.fn().mockReturnValue({
      leftJoin: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue(rows)
      })
    })
  };
}

function selectPatchListResult(rows: unknown[]) {
  return {
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        orderBy: vi.fn().mockReturnValue({
          limit: vi.fn().mockReturnValue({
            offset: vi.fn().mockResolvedValue(rows)
          })
        })
      })
    })
  };
}

// Like selectPatchListResult but records the orderBy/limit/offset args so a test
// can assert how sort + pagination params were translated into the query.
function selectPatchListCapture(rows: unknown[], capture: {
  where?: unknown;
  orderBy?: unknown;
  orderByAll?: unknown[];
  limit?: unknown;
  offset?: unknown;
}) {
  return {
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockImplementation((where: unknown) => {
        capture.where = where;
        return {
        orderBy: vi.fn().mockImplementation((...args: unknown[]) => {
          const [arg] = args;
          capture.orderBy = arg;
          capture.orderByAll = args;
          return {
            limit: vi.fn().mockImplementation((lim: unknown) => {
              capture.limit = lim;
              return {
                offset: vi.fn().mockImplementation((off: unknown) => {
                  capture.offset = off;
                  return Promise.resolve(rows);
                })
              };
            })
          };
        })
        };
      })
    })
  };
}

// True when `target` appears anywhere inside a mocked drizzle expression tree
// (`sql` is mocked to `{ strings, values }`, `and`/`eq` to `{ op, ... }`).
function exprContains(expr: unknown, target: unknown, seen = new Set<unknown>()): boolean {
  if (expr === target) return true;
  if (expr === null || typeof expr !== 'object' || seen.has(expr)) return false;
  seen.add(expr);
  return Object.values(expr as Record<string, unknown>).some((v) => exprContains(v, target, seen));
}

function selectSourceCountsResult(rows: Array<{ source: string; count: number }> = []) {
  return {
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        groupBy: vi.fn().mockResolvedValue(rows)
      })
    })
  };
}

describe('patch routes', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(db.execute).mockResolvedValue(undefined as any);
    vi.mocked(getCurrentDbAccessContext).mockReturnValue(undefined);
    mockAuthState.scope = 'organization';
    mockAuthState.orgId = ACCESSIBLE_ORG_ID;
    mockAuthState.partnerId = null;
    mockAuthState.partnerOrgAccess = null;
    mockAuthState.accessibleOrgIds = [ACCESSIBLE_ORG_ID];
    mockAuthState.permissions = [{ resource: '*', action: '*' }];
    mockAuthState.allowedSiteIds = undefined;
    const defaultScope = restrictedReportScope(ACCESSIBLE_ORG_ID, [REPORT_SITE_A]);
    reportAuthorityState.result = {
      ok: true,
      authority: {
        principalKind: 'user',
        scope: defaultScope,
        principalUserId: USER_ID,
        capturedAt: new Date('2026-09-06T12:00:00Z'),
        fingerprint: siteScopeFingerprint(defaultScope),
      },
    };
    app = new Hono();
    app.route('/patches', patchRoutes);
  });

  it('queues patch scans in parallel and reports skipped/missing devices', async () => {
    vi.mocked(db.select).mockReturnValueOnce(selectWhereResult([
      { id: DEVICE_A, orgId: ACCESSIBLE_ORG_ID },
      { id: DEVICE_B, orgId: BLOCKED_ORG_ID },
      { id: DEVICE_C, orgId: ACCESSIBLE_ORG_ID }
    ]) as any);

    vi.mocked(queueCommandForExecution).mockImplementation(async (deviceId: string) => {
      if (deviceId === DEVICE_C) {
        return { error: 'queue failure' } as any;
      }
      return {
        command: {
          id: `cmd-${deviceId}`,
          status: 'sent'
        }
      } as any;
    });

    const res = await app.request('/patches/scan', {
      method: 'POST',
      headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceIds: [DEVICE_A, DEVICE_B, DEVICE_C, DEVICE_D],
        source: 'apple'
      })
    });

    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.success).toBe(false);
    expect(body.deviceCount).toBe(2);
    expect(body.queuedCommandIds).toEqual([`cmd-${DEVICE_A}`]);
    expect(body.dispatchedCommandIds).toEqual([`cmd-${DEVICE_A}`]);
    expect(body.pendingCommandIds).toEqual([]);
    expect(body.failedDeviceIds).toEqual([DEVICE_C]);
    expect(body.skipped.missingDeviceIds).toEqual([DEVICE_D]);
    expect(body.skipped.inaccessibleDeviceIds).toEqual([DEVICE_B]);

    expect(queueCommandForExecution).toHaveBeenCalledTimes(2);
    expect(queueCommandForExecution).toHaveBeenCalledWith(
      DEVICE_A,
      'patch_scan',
      { source: 'apple' },
      { userId: USER_ID, preferHeartbeat: false }
    );
  });

  it('infers patch os from source when osTypes is missing', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(selectPatchListResult([
        {
          id: PATCH_ID,
          title: 'Safari Update',
          description: null,
          source: 'apple',
          severity: 'important',
          category: 'system',
          osTypes: null,
          inferredOs: null,
          releaseDate: null,
          requiresReboot: false,
          downloadSizeMb: null,
          createdAt: new Date('2026-02-07T00:00:00.000Z')
        }
      ]) as any)
      .mockReturnValueOnce(selectWhereResult([{ count: 1 }]) as any)
      .mockReturnValueOnce(selectSourceCountsResult() as any);

    const res = await app.request('/patches', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' }
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toHaveLength(1);
    expect(body.data[0].os).toBe('macos');
  });

  // GET /patches was scope-only: every sibling patch READ requires
  // `devices:read` (compliance.ts, approvals.ts), but the list route — which
  // returns the same patch inventory, joined per-org — required no permission
  // at all, so a token holding NO device permission could still enumerate it.
  it('denies the patch list without devices:read', async () => {
    mockAuthState.permissions = [{ resource: 'reports', action: 'read' }];

    const res = await app.request('/patches', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' }
    });

    expect(res.status).toBe(403);
    // Refused before any query runs.
    expect(db.select).not.toHaveBeenCalled();
  });

  it('denies patch detail without devices:read', async () => {
    mockAuthState.permissions = [{ resource: 'reports', action: 'read' }];

    const res = await app.request(`/patches/${PATCH_ID}`, {
      method: 'GET',
      headers: { Authorization: 'Bearer token' }
    });

    expect(res.status).toBe(403);
    expect(db.select).not.toHaveBeenCalled();
  });

  it('allows the patch list with devices:read', async () => {
    mockAuthState.permissions = [{ resource: 'devices', action: 'read' }];
    vi.mocked(db.select)
      .mockReturnValueOnce(selectPatchListResult([]) as any)
      .mockReturnValueOnce(selectWhereResult([{ count: 0 }]) as any)
      .mockReturnValueOnce(selectSourceCountsResult() as any);

    const res = await app.request('/patches', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' }
    });

    expect(res.status).toBe(200);
  });

  it('includes cveIds and version in the patch list response', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(selectPatchListResult([
        {
          id: PATCH_ID,
          title: 'Mozilla Firefox',
          description: null,
          source: 'third_party',
          severity: 'important',
          category: 'application',
          version: '128.0.3',
          osTypes: ['windows'],
          inferredOs: null,
          cveIds: ['CVE-2024-1234'],
          releaseDate: null,
          requiresReboot: false,
          downloadSizeMb: null,
          createdAt: new Date('2026-02-07T00:00:00.000Z')
        }
      ]) as any)
      .mockReturnValueOnce(selectWhereResult([{ count: 1 }]) as any)
      .mockReturnValueOnce(selectSourceCountsResult() as any);

    const res = await app.request('/patches', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' }
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toHaveLength(1);
    expect(body.data[0].cveIds).toEqual(['CVE-2024-1234']);
    expect(body.data[0].version).toBe('128.0.3');
    // No failed attempt → explicit null, not an absent field.
    expect(body.data[0].installFailure).toBeNull();
  });

  it.each([[undefined], [[REPORT_SITE_A]], [[]]])('passes the caller site restriction %j to the failure overlay (#4223)', async (allowedSiteIds) => {
    mockAuthState.allowedSiteIds = allowedSiteIds;
    const failure = {
      deviceCount: 1,
      error: 'preflight check "battery" failed: running on battery power (battery: 76%)',
      failedAt: '2026-08-29T18:00:00.000Z'
    };
    vi.mocked(loadPatchInstallFailures).mockResolvedValueOnce(new Map([[PATCH_ID, failure]]));
    vi.mocked(db.select)
      .mockReturnValueOnce(selectPatchListResult([
        {
          id: PATCH_ID,
          title: 'KB5041585',
          description: null,
          source: 'microsoft',
          severity: 'important',
          category: 'security',
          version: null,
          osTypes: ['windows'],
          inferredOs: null,
          cveIds: [],
          releaseDate: null,
          requiresReboot: true,
          downloadSizeMb: null,
          createdAt: new Date('2026-08-01T00:00:00.000Z')
        }
      ]) as any)
      .mockReturnValueOnce(selectWhereResult([{ count: 1 }]) as any)
      .mockReturnValueOnce(selectSourceCountsResult() as any);

    const res = await app.request('/patches', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' }
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data[0].installFailure).toEqual(failure);
    expect(vi.mocked(loadPatchInstallFailures)).toHaveBeenCalledWith([PATCH_ID], { orgId: undefined, allowedSiteIds });
  });

  describe('outstanding device count (#8728)', () => {
    const OTHER_PATCH_ID = '88888888-8888-4888-8888-888888888888';
    const listRow = (id: string) => ({
      id,
      title: `Patch ${id.slice(0, 4)}`,
      description: null,
      source: 'microsoft',
      severity: 'important',
      category: 'security',
      version: null,
      osTypes: ['windows'],
      inferredOs: null,
      cveIds: [],
      releaseDate: null,
      requiresReboot: false,
      downloadSizeMb: null,
      createdAt: new Date('2026-08-01T00:00:00.000Z')
    });

    function mockListPage() {
      vi.mocked(db.select)
        .mockReturnValueOnce(selectPatchListResult([listRow(PATCH_ID), listRow(OTHER_PATCH_ID)]) as any)
        .mockReturnValueOnce(selectWhereResult([{ count: 2 }]) as any)
        .mockReturnValueOnce(selectSourceCountsResult() as any);
    }

    it('overlays one integer per row from a single per-page load, 0 when absent', async () => {
      vi.mocked(loadOutstandingDeviceCounts).mockResolvedValueOnce(new Map([[PATCH_ID, 7]]));
      mockListPage();

      const res = await app.request('/patches', { headers: { Authorization: 'Bearer token' } });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data[0].outstandingDeviceCount).toBe(7);
      expect(body.data[1].outstandingDeviceCount).toBe(0);
      expect(vi.mocked(loadOutstandingDeviceCounts)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(loadOutstandingDeviceCounts)).toHaveBeenCalledWith(
        [PATCH_ID, OTHER_PATCH_ID],
        OUTSTANDING_SCOPE
      );
      // Scoped by the caller's auth; ?orgId= narrowing is covered against real
      // Postgres in patchOutstandingDevices.integration.test.ts.
      expect(vi.mocked(resolveOutstandingDeviceScope)).toHaveBeenCalledWith(
        expect.objectContaining({ orgCondition: expect.any(Function) }),
        expect.objectContaining({ orgId: undefined })
      );
    });

    it('reports 0 for every row without querying when the caller can see no devices', async () => {
      vi.mocked(resolveOutstandingDeviceScope).mockReturnValueOnce(null);
      mockListPage();

      const res = await app.request('/patches', { headers: { Authorization: 'Bearer token' } });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.map((p: { outstandingDeviceCount: number }) => p.outstandingDeviceCount)).toEqual([0, 0]);
      expect(vi.mocked(loadOutstandingDeviceCounts)).not.toHaveBeenCalled();
    });
  });

  describe('GET /patches severitySource (#9387 gap 2)', () => {
    const OTHER_PATCH_ID = '99999999-9999-4999-8999-999999999999';
    const listRow = (id: string, severity: string) => ({
      id,
      title: `Patch ${id.slice(0, 4)}`,
      description: null,
      source: 'microsoft',
      severity,
      category: 'security',
      version: null,
      osTypes: ['windows'],
      inferredOs: null,
      cveIds: [],
      releaseDate: null,
      requiresReboot: false,
      downloadSizeMb: null,
      createdAt: new Date('2026-08-01T00:00:00.000Z')
    });

    it('marks a row derived only when its displayed severity is the derived device report', async () => {
      vi.mocked(loadCatalogReportedSeverities).mockResolvedValueOnce(new Map([
        [PATCH_ID, { severity: 'important', source: 'derived' as const }],
        // Displayed value differs from the device report (e.g. a trusted
        // shared value) — the device's provenance must not be attached.
        [OTHER_PATCH_ID, { severity: 'important', source: 'derived' as const }],
      ]));
      vi.mocked(db.select)
        .mockReturnValueOnce(selectPatchListResult([listRow(PATCH_ID, 'important'), listRow(OTHER_PATCH_ID, 'unknown')]) as any)
        .mockReturnValueOnce(selectWhereResult([{ count: 2 }]) as any)
        .mockReturnValueOnce(selectSourceCountsResult() as any);

      const res = await app.request('/patches', { headers: { Authorization: 'Bearer token' } });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data[0].severitySource).toBe('derived');
      expect(body.data[1].severitySource).toBeNull();
      expect(vi.mocked(loadCatalogReportedSeverities)).toHaveBeenCalledWith(
        [PATCH_ID, OTHER_PATCH_ID],
        OUTSTANDING_SCOPE
      );
    });

    it('returns null provenance without querying when the caller can see no devices', async () => {
      vi.mocked(resolveOutstandingDeviceScope).mockReturnValueOnce(null);
      vi.mocked(db.select)
        .mockReturnValueOnce(selectPatchListResult([listRow(PATCH_ID, 'important')]) as any)
        .mockReturnValueOnce(selectWhereResult([{ count: 1 }]) as any)
        .mockReturnValueOnce(selectSourceCountsResult() as any);

      const res = await app.request('/patches', { headers: { Authorization: 'Bearer token' } });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data[0].severitySource).toBeNull();
      expect(vi.mocked(loadCatalogReportedSeverities)).not.toHaveBeenCalled();
    });
  });

  describe('GET /patches/:id/devices (#8728)', () => {
    const device = {
      deviceId: DEVICE_A,
      hostname: 'laptop-a',
      status: 'online',
      lastCheckedAt: '2026-10-01T12:00:00.000Z'
    };

    it('returns the outstanding devices with default pagination', async () => {
      vi.mocked(listOutstandingDevices).mockResolvedValueOnce({ visible: true, devices: [device], total: 1 });

      const res = await app.request(`/patches/${PATCH_ID}/devices`, {
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        data: [device],
        pagination: { page: 1, limit: 50, total: 1 }
      });
      expect(vi.mocked(listOutstandingDevices)).toHaveBeenCalledWith(PATCH_ID, OUTSTANDING_SCOPE, {
        limit: 50,
        offset: 0
      });
    });

    it('caps the page size at 200 and turns page into an offset', async () => {
      const res = await app.request(`/patches/${PATCH_ID}/devices?limit=1000&page=3`, {
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      expect(vi.mocked(listOutstandingDevices)).toHaveBeenCalledWith(PATCH_ID, OUTSTANDING_SCOPE, {
        limit: 200,
        offset: 400
      });
    });

    it('returns 404 when the patch is not visible in the caller\'s scope', async () => {
      vi.mocked(listOutstandingDevices).mockResolvedValueOnce({ visible: false, devices: [], total: 0 });

      const res = await app.request(`/patches/${PATCH_ID}/devices`, {
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'Patch not found' });
    });

    it('returns 404 without querying when the caller can see no devices', async () => {
      vi.mocked(resolveOutstandingDeviceScope).mockReturnValueOnce(null);

      const res = await app.request(`/patches/${PATCH_ID}/devices`, {
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(404);
      expect(vi.mocked(listOutstandingDevices)).not.toHaveBeenCalled();
    });

    it('returns 403 for an ?orgId= the caller cannot access', async () => {
      const res = await app.request(`/patches/${PATCH_ID}/devices?orgId=${BLOCKED_ORG_ID}`, {
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(403);
      expect(vi.mocked(listOutstandingDevices)).not.toHaveBeenCalled();
    });

    it('denies the device list without devices:read', async () => {
      mockAuthState.permissions = [{ resource: 'patches', action: 'read' }];

      const res = await app.request(`/patches/${PATCH_ID}/devices`, {
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(403);
    });

    it('rejects a non-uuid patch id with 400', async () => {
      const res = await app.request('/patches/not-a-uuid/devices', {
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(400);
    });
  });

  it('defaults to newest-first (desc createdAt) when no sort params are supplied', async () => {
    const capture: { orderBy?: unknown; limit?: unknown; offset?: unknown } = {};
    vi.mocked(db.select)
      .mockReturnValueOnce(selectPatchListCapture([], capture) as any)
      .mockReturnValueOnce(selectWhereResult([{ count: 0 }]) as any)
      .mockReturnValueOnce(selectSourceCountsResult() as any);

    const res = await app.request('/patches', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' }
    });

    expect(res.status).toBe(200);
    expect(capture.orderBy).toEqual({ op: 'desc', value: 'patches.createdAt' });
  });

  // #3157: the web now pages through this endpoint instead of taking only the
  // first page, which makes row order across pages load-bearing. `created_at`
  // is defaultNow() and agent ingest runs inside a transaction, so an entire
  // scan report shares one timestamp — LIMIT/OFFSET over that alone has no
  // defined order between pages, and a walk would get some rows twice and miss
  // others. The unique `id` tiebreaker is what makes the walk an enumeration.
  it('appends a unique id tiebreaker to the sort so paging is stable', async () => {
    const capture: { orderBy?: unknown; orderByAll?: unknown[] } = {};
    vi.mocked(db.select)
      .mockReturnValueOnce(selectPatchListCapture([], capture) as any)
      .mockReturnValueOnce(selectWhereResult([{ count: 0 }]) as any)
      .mockReturnValueOnce(selectSourceCountsResult() as any);

    const res = await app.request('/patches', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' }
    });

    expect(res.status).toBe(200);
    expect(capture.orderByAll).toEqual([
      { op: 'desc', value: 'patches.createdAt' },
      { op: 'desc', value: 'patches.id' },
    ]);
  });

  it('keeps the id tiebreaker aligned with an ascending explicit sort', async () => {
    const capture: { orderBy?: unknown; orderByAll?: unknown[] } = {};
    vi.mocked(db.select)
      .mockReturnValueOnce(selectPatchListCapture([], capture) as any)
      .mockReturnValueOnce(selectWhereResult([{ count: 0 }]) as any)
      .mockReturnValueOnce(selectSourceCountsResult() as any);

    const res = await app.request('/patches?sortBy=severity&sortDir=asc', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' }
    });

    expect(res.status).toBe(200);
    const projectedSeverity = (vi.mocked(db.select).mock.calls[0]?.[0] as { severity: unknown }).severity;
    expect(capture.orderByAll).toEqual([
      { op: 'asc', value: projectedSeverity },
      { op: 'asc', value: 'patches.id' },
    ]);
  });

  it('maps a whitelisted sortBy/sortDir to the matching column and direction', async () => {
    const capture: { orderBy?: unknown; limit?: unknown; offset?: unknown } = {};
    vi.mocked(db.select)
      .mockReturnValueOnce(selectPatchListCapture([], capture) as any)
      .mockReturnValueOnce(selectWhereResult([{ count: 0 }]) as any)
      .mockReturnValueOnce(selectSourceCountsResult() as any);

    const res = await app.request('/patches?sortBy=source&sortDir=desc', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' }
    });

    expect(res.status).toBe(200);
    expect(capture.orderBy).toEqual({ op: 'desc', value: 'patches.source' });
  });

  it('sorts sortBy=title on the same resolved title the list returns', async () => {
    const capture: { orderBy?: unknown } = {};
    vi.mocked(db.select)
      .mockReturnValueOnce(selectPatchListCapture([], capture) as any)
      .mockReturnValueOnce(selectWhereResult([{ count: 0 }]) as any)
      .mockReturnValueOnce(selectSourceCountsResult() as any);

    const res = await app.request('/patches?sortBy=title&sortDir=asc', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' }
    });

    expect(res.status).toBe(200);
    const projectedTitle = (vi.mocked(db.select).mock.calls[0]?.[0] as { title: unknown }).title;
    expect(projectedTitle).not.toBe('patches.title');
    expect(capture.orderBy).toEqual({ op: 'asc', value: projectedTitle });
  });

  it('defaults sort direction to asc when sortBy is given without sortDir', async () => {
    const capture: { orderBy?: unknown; limit?: unknown; offset?: unknown } = {};
    vi.mocked(db.select)
      .mockReturnValueOnce(selectPatchListCapture([], capture) as any)
      .mockReturnValueOnce(selectWhereResult([{ count: 0 }]) as any)
      .mockReturnValueOnce(selectSourceCountsResult() as any);

    const res = await app.request('/patches?sortBy=severity', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' }
    });

    expect(res.status).toBe(200);
    const projectedSeverity = (vi.mocked(db.select).mock.calls[0]?.[0] as { severity: unknown }).severity;
    expect(capture.orderBy).toEqual({ op: 'asc', value: projectedSeverity });
  });

  // #9387 gap 1: `patches.severity` stays 'unknown' for microsoft/apple/linux
  // rows, so the list resolves it from the caller's own device reports. The
  // real SQL (highest report wins, tenant isolation, filter/sort agreement) is
  // covered against Postgres in
  // __tests__/integration/patchCatalogSeverity.integration.test.ts; these pin
  // the wiring — one expression, scoped by the caller's device scope, used for
  // the column, the filter and the sort.
  describe('resolved severity (#9387)', () => {
    function mockCapturedList(capture: { where?: unknown; orderBy?: unknown }) {
      vi.mocked(db.select)
        .mockReturnValueOnce(selectPatchListCapture([], capture) as any)
        .mockReturnValueOnce(selectWhereResult([{ count: 0 }]) as any)
        .mockReturnValueOnce(selectSourceCountsResult() as any);
    }
    const projectedSeverity = () =>
      (vi.mocked(db.select).mock.calls[0]?.[0] as { severity: unknown }).severity;

    it('projects a severity scoped by the caller\'s device scope, not the raw column', async () => {
      mockCapturedList({});

      const res = await app.request('/patches', { headers: { Authorization: 'Bearer token' } });

      expect(res.status).toBe(200);
      const severity = projectedSeverity();
      expect(severity).not.toBe('patches.severity');
      expect(exprContains(severity, 'patches.severity')).toBe(true);
      expect(exprContains(severity, 'devicePatches.reportedSeverity')).toBe(true);
      expect(exprContains(severity, OUTSTANDING_SCOPE[0])).toBe(true);
    });

    it('filters ?severity= on the same resolved expression the column shows', async () => {
      const capture: { where?: unknown } = {};
      mockCapturedList(capture);

      const res = await app.request('/patches?severity=critical', {
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const severity = projectedSeverity();
      expect(exprContains(capture.where, severity)).toBe(true);
      expect(exprContains(capture.where, 'critical')).toBe(true);
      expect(exprContains(capture.where, 'devicePatches.reportedSeverity')).toBe(true);
      expect(exprContains(capture.where, OUTSTANDING_SCOPE[0])).toBe(true);
    });

    it('sorts sortBy=severity on the same scoped resolved expression', async () => {
      const capture: { orderBy?: unknown } = {};
      mockCapturedList(capture);

      const res = await app.request('/patches?sortBy=severity&sortDir=desc', {
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      expect(capture.orderBy).toEqual({ op: 'desc', value: projectedSeverity() });
      expect(exprContains(capture.orderBy, 'devicePatches.reportedSeverity')).toBe(true);
      expect(exprContains(capture.orderBy, OUTSTANDING_SCOPE[0])).toBe(true);
    });

    it('falls back to the trusted column only when the caller can see no devices', async () => {
      vi.mocked(resolveOutstandingDeviceScope).mockReturnValueOnce(null);
      mockCapturedList({});

      const res = await app.request('/patches', { headers: { Authorization: 'Bearer token' } });

      expect(res.status).toBe(200);
      const severity = projectedSeverity();
      expect(exprContains(severity, 'patches.severity')).toBe(true);
      expect(exprContains(severity, 'devicePatches.reportedSeverity')).toBe(false);
    });
  });

  it('rejects an unknown sortBy column with 400', async () => {
    const res = await app.request('/patches?sortBy=dropTable', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' }
    });

    expect(res.status).toBe(400);
  });

  it('rejects an invalid sortDir with 400', async () => {
    const res = await app.request('/patches?sortBy=title&sortDir=sideways', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' }
    });

    expect(res.status).toBe(400);
  });

  it('honors a page size up to the raised 200 cap', async () => {
    const capture: { orderBy?: unknown; limit?: unknown; offset?: unknown } = {};
    vi.mocked(db.select)
      .mockReturnValueOnce(selectPatchListCapture([], capture) as any)
      .mockReturnValueOnce(selectWhereResult([{ count: 0 }]) as any)
      .mockReturnValueOnce(selectSourceCountsResult() as any);

    const res = await app.request('/patches?limit=200', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' }
    });

    expect(res.status).toBe(200);
    expect(capture.limit).toBe(200);
  });

  it('clamps a limit above the 200 cap down to 200', async () => {
    const capture: { orderBy?: unknown; limit?: unknown; offset?: unknown } = {};
    vi.mocked(db.select)
      .mockReturnValueOnce(selectPatchListCapture([], capture) as any)
      .mockReturnValueOnce(selectWhereResult([{ count: 0 }]) as any)
      .mockReturnValueOnce(selectSourceCountsResult() as any);

    const res = await app.request('/patches?limit=5000', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' }
    });

    expect(res.status).toBe(200);
    expect(capture.limit).toBe(200);
  });

  it('infers patch os from associated device when source is third_party', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(selectPatchListResult([
        {
          id: PATCH_ID,
          title: 'Google Chrome',
          description: null,
          source: 'third_party',
          severity: 'important',
          category: 'application',
          osTypes: null,
          inferredOs: 'macos',
          releaseDate: null,
          requiresReboot: false,
          downloadSizeMb: null,
          createdAt: new Date('2026-02-07T00:00:00.000Z')
        }
      ]) as any)
      .mockReturnValueOnce(selectWhereResult([{ count: 1 }]) as any)
      .mockReturnValueOnce(selectSourceCountsResult() as any);

    const res = await app.request('/patches', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' }
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toHaveLength(1);
    expect(body.data[0].os).toBe('macos');
  });

  it('returns compliance summary using joined patch filters', async () => {
    const groupBy = vi.fn().mockResolvedValue([
      { status: 'installed', count: 6 },
      { status: 'pending', count: 2 },
      { status: 'failed', count: 1 }
    ]);
    const where = vi.fn().mockReturnValue({ groupBy });
    const innerJoin = vi.fn().mockReturnValue({ where });

    // deviceBreakdown chain: .from().innerJoin().innerJoin().where().groupBy().having().orderBy()
    const deviceBreakdownResult = vi.fn().mockResolvedValue([]);
    const deviceBreakdownHaving = vi.fn().mockReturnValue({ orderBy: deviceBreakdownResult });
    const deviceBreakdownGroupBy = vi.fn().mockReturnValue({ having: deviceBreakdownHaving });
    const deviceBreakdownWhere = vi.fn().mockReturnValue({ groupBy: deviceBreakdownGroupBy });
    const deviceBreakdownInnerJoin2 = vi.fn().mockReturnValue({ where: deviceBreakdownWhere });
    const deviceBreakdownInnerJoin1 = vi.fn().mockReturnValue({ innerJoin: deviceBreakdownInnerJoin2 });

    // severityCounts chain: .from().innerJoin().where().groupBy()
    const severityGroupBy = vi.fn().mockResolvedValue([]);
    const severityWhere = vi.fn().mockReturnValue({ groupBy: severityGroupBy });
    const severityInnerJoin = vi.fn().mockReturnValue({ where: severityWhere });

    vi.mocked(db.select)
      // resolvePartnerIdForOrg: organizations SELECT
      .mockReturnValueOnce(selectWhereLimitResult([{ partnerId: PARTNER_ID }]) as any)
      // org device IDs
      .mockReturnValueOnce(selectWhereResult([{ id: DEVICE_A }, { id: DEVICE_C }]) as any)
      // candidatePatchRows (pre-fetch for preApprovedPatchIds)
      .mockReturnValueOnce(selectWhereResult([]) as any)
      // approvedRows (withSystemDbAccessContext pre-fetch — empty, no candidates)
      // (skipped: candidatePatchIds.length === 0, so approvedRows fetch doesn't happen)
      // status counts
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          innerJoin
        })
      } as any)
      // device breakdown
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ innerJoin: deviceBreakdownInnerJoin1 }) } as any)
      // severity counts
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ innerJoin: severityInnerJoin }) } as any);

    const res = await app.request(`/patches/compliance?orgId=${ACCESSIBLE_ORG_ID}&source=apple&severity=critical`, {
      method: 'GET',
      headers: { Authorization: 'Bearer token' }
    });

    expect(res.status).toBe(200);
    const body = await res.json();

    expect(innerJoin).toHaveBeenCalledTimes(1);
    expect(body.data.summary.total).toBe(9);
    expect(body.data.summary.installed).toBe(6);
    expect(body.data.summary.pending).toBe(2);
    expect(body.data.summary.failed).toBe(1);
    expect(body.data.filters).toEqual({ source: 'apple', severity: 'critical', ringId: null });
  });

  it('system-scope compliance: correlated partner subquery marks approved patches correctly (null effectivePartnerId path)', async () => {
    // Simulates GET /patches/compliance with no orgId and no ringId — the
    // "all orgs" aggregate view for a system-scope caller. effectivePartnerId
    // is null in this path, so a scalar pa.partner_id = NULL::uuid bind would
    // make every device-patch report as unapproved. The correlated subquery
    // (pa.partner_id = (select o.partner_id from organizations o where o.id = ...))
    // resolves each device's partner independently and must match.
    mockAuthState.scope = 'system';
    mockAuthState.orgId = null;
    mockAuthState.partnerId = null;
    mockAuthState.accessibleOrgIds = null;

    const groupBy = vi.fn().mockResolvedValue([
      { status: 'installed', count: 3 },
      { status: 'pending', count: 1 }
    ]);
    const where = vi.fn().mockReturnValue({ groupBy });
    const innerJoin = vi.fn().mockReturnValue({ where });

    const deviceBreakdownResult = vi.fn().mockResolvedValue([
      {
        deviceId: DEVICE_A,
        hostname: 'host-a',
        osType: 'windows',
        lastSeenAt: null,
        missingCount: 1,
        approvedMissing: 1,   // correlated subquery should match for this device
        unapprovedMissing: 0,
        criticalCount: 0,
        importantCount: 1,
        osMissing: 1,
        thirdPartyMissing: 0,
        lastInstalledAt: null,
        pendingReboot: false,
        lastScannedAt: null
      }
    ]);
    const deviceBreakdownHaving = vi.fn().mockReturnValue({ orderBy: deviceBreakdownResult });
    const deviceBreakdownGroupBy = vi.fn().mockReturnValue({ having: deviceBreakdownHaving });
    const deviceBreakdownWhere = vi.fn().mockReturnValue({ groupBy: deviceBreakdownGroupBy });
    const deviceBreakdownInnerJoin2 = vi.fn().mockReturnValue({ where: deviceBreakdownWhere });
    const deviceBreakdownInnerJoin1 = vi.fn().mockReturnValue({ innerJoin: deviceBreakdownInnerJoin2 });

    const severityGroupBy = vi.fn().mockResolvedValue([]);
    const severityWhere = vi.fn().mockReturnValue({ groupBy: severityGroupBy });
    const severityInnerJoin = vi.fn().mockReturnValue({ where: severityWhere });

    vi.mocked(db.select)
      // org device IDs (system scope: orgCondition returns op:'orgCondition')
      .mockReturnValueOnce(selectWhereResult([{ id: DEVICE_A }]) as any)
      // status counts
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ innerJoin }) } as any)
      // device breakdown
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ innerJoin: deviceBreakdownInnerJoin1 }) } as any)
      // severity counts
      .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ innerJoin: severityInnerJoin }) } as any);

    const res = await app.request('/patches/compliance', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' }
    });

    expect(res.status).toBe(200);
    const body = await res.json();

    // The correlated subquery resolves per-device — approved patches must show
    // as approved (approvedMissing > 0, unapprovedMissing === 0).
    expect(body.data.devicesNeedingPatches).toHaveLength(1);
    expect(body.data.devicesNeedingPatches[0].approvedMissing).toBe(1);
    expect(body.data.devicesNeedingPatches[0].unapprovedMissing).toBe(0);
    expect(body.data.summary.total).toBe(4);
    expect(body.data.summary.installed).toBe(3);
  });

  it('queues a compliance report request and returns a persisted report id', async () => {
    const reportId = '55555555-5555-5555-5555-555555555555';
    const values = vi.fn().mockReturnValue({
      returning: vi.fn().mockResolvedValue([
        {
          id: reportId,
          orgId: ACCESSIBLE_ORG_ID,
          status: 'pending',
          format: 'csv'
        }
      ])
    });

    vi.mocked(db.insert).mockReturnValueOnce({
      values,
    } as any);

    const res = await app.request('/patches/compliance/report?source=apple&severity=critical', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' }
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.reportId).toBe(reportId);
    expect(body.status).toBe('queued');
    expect(body.format).toBe('csv');
    expect(body.source).toBe('apple');
    expect(body.severity).toBe('critical');
    expect(enqueuePatchComplianceReport).toHaveBeenCalledWith(reportId);
    expect(values).toHaveBeenCalledWith(expect.objectContaining({
      orgId: ACCESSIBLE_ORG_ID,
      requestedBy: USER_ID,
      executionScopeVersion: 1,
      executionScopeKind: 'restricted',
      executionScopeSiteIds: [REPORT_SITE_A],
      executionScopeUserId: USER_ID,
      executionScopeFingerprint: siteScopeFingerprint(
        restrictedReportScope(ACCESSIBLE_ORG_ID, [REPORT_SITE_A]),
      ),
      executionScopePrincipalKind: 'user',
    }));
  });

  it('fails closed before persistence when exact export authority cannot be resolved', async () => {
    reportAuthorityState.result = {
      ok: false,
      reason: 'empty_scope',
    } as any;

    const res = await app.request('/patches/compliance/report', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(403);
    expect(db.insert).not.toHaveBeenCalled();
    expect(enqueuePatchComplianceReport).not.toHaveBeenCalled();
  });

  it('denies queueing a compliance report without reports export permission', async () => {
    mockAuthState.permissions = [{ resource: 'reports', action: 'write' }];

    const res = await app.request('/patches/compliance/report?source=apple&severity=critical', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' }
    });

    expect(res.status).toBe(403);
    expect(db.insert).not.toHaveBeenCalled();
    expect(enqueuePatchComplianceReport).not.toHaveBeenCalled();
  });

  it('allows queueing a compliance report with reports export permission', async () => {
    const reportId = '55555555-5555-5555-5555-555555555555';
    mockAuthState.permissions = [{ resource: 'reports', action: 'export' }];

    vi.mocked(db.insert).mockReturnValueOnce({
      values: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([
          {
            id: reportId,
            orgId: ACCESSIBLE_ORG_ID,
            status: 'pending',
            format: 'csv'
          }
        ])
      })
    } as any);

    const res = await app.request('/patches/compliance/report?source=apple&severity=critical', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' }
    });

    expect(res.status).toBe(200);
    expect(enqueuePatchComplianceReport).toHaveBeenCalledWith(reportId);
  });

  it('allows report status with reports read permission', async () => {
    const reportId = '55555555-5555-5555-5555-555555555555';
    const now = new Date('2026-05-02T12:00:00Z');
    mockAuthState.permissions = [{ resource: 'reports', action: 'read' }];
    vi.mocked(db.select).mockReturnValueOnce(selectWhereLimitResult([{
      id: reportId,
      orgId: ACCESSIBLE_ORG_ID,
      status: 'completed',
      format: 'csv',
      source: 'apple',
      severity: 'critical',
      summary: { total: 1 },
      rowCount: 1,
      errorMessage: null,
      startedAt: now,
      completedAt: now,
      createdAt: now,
      outputPath: '/tmp/report.csv',
      ...reportScopeColumns(
        restrictedReportScope(ACCESSIBLE_ORG_ID, [REPORT_SITE_A]),
        USER_ID,
        now,
      ),
    }]) as any);

    const res = await app.request(`/patches/compliance/report/${reportId}`, {
      method: 'GET',
      headers: { Authorization: 'Bearer token' }
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.id).toBe(reportId);
  });

  it('returns an opaque not-found when current read scope is narrower than the stored report scope', async () => {
    const reportId = '55555555-5555-5555-5555-555555555555';
    const now = new Date('2026-05-02T12:00:00Z');
    mockAuthState.permissions = [{ resource: 'reports', action: 'read' }];
    reportAuthorityState.result.authority.scope = {
      version: 1,
      kind: 'restricted',
      orgId: ACCESSIBLE_ORG_ID,
      siteIds: [REPORT_SITE_B],
    };
    vi.mocked(db.select).mockReturnValueOnce(selectWhereLimitResult([{
      id: reportId,
      orgId: ACCESSIBLE_ORG_ID,
      status: 'completed',
      format: 'csv',
      outputPath: '/tmp/report.csv',
      ...reportScopeColumns(
        restrictedReportScope(ACCESSIBLE_ORG_ID, [REPORT_SITE_A]),
        USER_ID,
        now,
      ),
    }]) as any);

    const res = await app.request(`/patches/compliance/report/${reportId}`, {
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Report not found' });
  });

  it('returns an opaque not-found for legacy report scope before exposing status metadata', async () => {
    const reportId = '55555555-5555-5555-5555-555555555555';
    mockAuthState.permissions = [{ resource: 'reports', action: 'read' }];
    vi.mocked(db.select).mockReturnValueOnce(selectWhereLimitResult([{
      id: reportId,
      orgId: ACCESSIBLE_ORG_ID,
      status: 'completed',
      format: 'csv',
      outputPath: '/tmp/report.csv',
      executionScopeVersion: null,
      executionScopeKind: null,
      executionScopeSiteIds: null,
      executionScopeUserId: null,
      executionScopeFingerprint: null,
      executionScopeCapturedAt: null,
      executionScopePrincipalKind: null,
    }]) as any);

    const res = await app.request(`/patches/compliance/report/${reportId}`, {
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(404);
  });

  it('denies report status without reports read permission', async () => {
    const reportId = '55555555-5555-5555-5555-555555555555';
    mockAuthState.permissions = [{ resource: 'devices', action: 'read' }];

    const res = await app.request(`/patches/compliance/report/${reportId}`, {
      method: 'GET',
      headers: { Authorization: 'Bearer token' }
    });

    expect(res.status).toBe(403);
    expect(db.select).not.toHaveBeenCalled();
  });

  it('denies report download without reports export permission', async () => {
    const reportId = '55555555-5555-5555-5555-555555555555';
    mockAuthState.permissions = [{ resource: 'reports', action: 'read' }];

    const res = await app.request(`/patches/compliance/report/${reportId}/download`, {
      method: 'GET',
      headers: { Authorization: 'Bearer token' }
    });

    expect(res.status).toBe(403);
    expect(db.select).not.toHaveBeenCalled();
  });

  it('returns an opaque not-found before file access when download scope has narrowed', async () => {
    const reportId = '55555555-5555-5555-5555-555555555555';
    const now = new Date('2026-05-02T12:00:00Z');
    mockAuthState.permissions = [{ resource: 'reports', action: 'export' }];
    reportAuthorityState.result.authority.scope = {
      version: 1,
      kind: 'restricted',
      orgId: ACCESSIBLE_ORG_ID,
      siteIds: [REPORT_SITE_B],
    };
    vi.mocked(db.select).mockReturnValueOnce(selectWhereLimitResult([{
      id: reportId,
      orgId: ACCESSIBLE_ORG_ID,
      status: 'completed',
      format: 'csv',
      outputPath: '/tmp/hidden-report.csv',
      ...reportScopeColumns(
        restrictedReportScope(ACCESSIBLE_ORG_ID, [REPORT_SITE_A]),
        USER_ID,
        now,
      ),
    }]) as any);

    const res = await app.request(`/patches/compliance/report/${reportId}/download`, {
      headers: { Authorization: 'Bearer token' },
    });

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Report not found' });
  });

  describe('report file retention', () => {
    const reportId = '55555555-5555-5555-5555-555555555555';
    const DAY_MS = 24 * 60 * 60 * 1000;

    function reportRow(overrides: Record<string, unknown>) {
      const capturedAt = new Date();
      return {
        id: reportId,
        orgId: ACCESSIBLE_ORG_ID,
        status: 'completed',
        format: 'csv',
        source: null,
        severity: null,
        summary: { total: 1 },
        rowCount: 1,
        errorMessage: null,
        startedAt: capturedAt,
        completedAt: capturedAt,
        createdAt: capturedAt,
        outputPath: `/tmp/${reportId}.csv`,
        ...reportScopeColumns(restrictedReportScope(ACCESSIBLE_ORG_ID, [REPORT_SITE_A]), USER_ID, capturedAt),
        ...overrides,
      };
    }

    it('returns 410 for an expired report download', async () => {
      mockAuthState.permissions = [{ resource: 'reports', action: 'export' }];
      vi.mocked(db.select).mockReturnValueOnce(selectWhereLimitResult([
        reportRow({ status: 'expired', outputPath: null }),
      ]) as any);

      const res = await app.request(`/patches/compliance/report/${reportId}/download`, {
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(410);
      expect((await res.json()).error).toMatch(/expired/i);
    });

    it('returns 410 for a completed report past the retention window even before the sweep has run', async () => {
      mockAuthState.permissions = [{ resource: 'reports', action: 'export' }];
      const old = new Date(Date.now() - 31 * DAY_MS);
      vi.mocked(db.select).mockReturnValueOnce(selectWhereLimitResult([
        reportRow({ completedAt: old, createdAt: old }),
      ]) as any);

      const res = await app.request(`/patches/compliance/report/${reportId}/download`, {
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(410);
    });

    it('still returns an opaque not-found (not 410) when the caller cannot see an expired report', async () => {
      mockAuthState.permissions = [{ resource: 'reports', action: 'export' }];
      reportAuthorityState.result.authority.scope = restrictedReportScope(ACCESSIBLE_ORG_ID, [REPORT_SITE_B]);
      vi.mocked(db.select).mockReturnValueOnce(selectWhereLimitResult([
        reportRow({ status: 'expired', outputPath: null }),
      ]) as any);

      const res = await app.request(`/patches/compliance/report/${reportId}/download`, {
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(404);
    });

    it('reports the expired state with no download URL', async () => {
      mockAuthState.permissions = [{ resource: 'reports', action: 'read' }];
      vi.mocked(db.select).mockReturnValueOnce(selectWhereLimitResult([
        reportRow({ status: 'expired', outputPath: null }),
      ]) as any);

      const res = await app.request(`/patches/compliance/report/${reportId}`, {
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.status).toBe('expired');
      expect(body.data.downloadUrl).toBeNull();
    });

    it('reports a completed report past the window as expired before the sweep has run', async () => {
      mockAuthState.permissions = [{ resource: 'reports', action: 'read' }];
      const old = new Date(Date.now() - 31 * DAY_MS);
      vi.mocked(db.select).mockReturnValueOnce(selectWhereLimitResult([
        reportRow({ completedAt: old, createdAt: old }),
      ]) as any);

      const res = await app.request(`/patches/compliance/report/${reportId}`, {
        headers: { Authorization: 'Bearer token' },
      });

      const body = await res.json();
      expect(body.data.status).toBe('expired');
      expect(body.data.downloadUrl).toBeNull();
    });

    it('keeps the download URL for a completed report inside the window', async () => {
      mockAuthState.permissions = [{ resource: 'reports', action: 'read' }];
      vi.mocked(db.select).mockReturnValueOnce(selectWhereLimitResult([reportRow({})]) as any);

      const res = await app.request(`/patches/compliance/report/${reportId}`, {
        headers: { Authorization: 'Bearer token' },
      });

      const body = await res.json();
      expect(body.data.status).toBe('completed');
      expect(body.data.downloadUrl).toBe(`/api/v1/patches/compliance/report/${reportId}/download`);
    });
  });

  it('queues rollback commands for accessible devices', async () => {
    const insertValues = vi.fn().mockResolvedValue(undefined);
    vi.mocked(db.select)
      .mockReturnValueOnce(selectWhereLimitResult([
        {
          id: PATCH_ID,
          source: 'apple',
          externalId: 'apple:example-patch',
          title: 'Example Patch'
        }
      ]) as any)
      .mockReturnValueOnce(selectLeftJoinWhereResult([
        { id: DEVICE_A, orgId: ACCESSIBLE_ORG_ID, siteId: null, observationId: 'dp-a' },
        { id: DEVICE_B, orgId: BLOCKED_ORG_ID, siteId: null, observationId: 'dp-b' }
      ]) as any);

    vi.mocked(queueCommandForExecution).mockResolvedValue({
      command: {
        id: 'cmd-rollback-1',
        status: 'sent'
      }
    } as any);
    vi.mocked(db.insert).mockReturnValue({
      values: insertValues
    } as any);

    const res = await app.request(`/patches/${PATCH_ID}/rollback`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        reason: 'Rollback validation',
        scheduleType: 'immediate',
        deviceIds: [DEVICE_A, DEVICE_B, DEVICE_D]
      })
    });

    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.success).toBe(true);
    expect(body.patchId).toBe(PATCH_ID);
    expect(body.deviceCount).toBe(1);
    expect(body.queuedCommandIds).toEqual(['cmd-rollback-1']);
    expect(body.dispatchedCommandIds).toEqual(['cmd-rollback-1']);
    expect(body.pendingCommandIds).toEqual([]);
    expect(body.failedDeviceIds).toEqual([]);
    expect(body.skipped.inaccessibleDeviceIds).toEqual([DEVICE_B]);
    expect(body.skipped.missingDeviceIds).toEqual([DEVICE_D]);

    expect(queueCommandForExecution).toHaveBeenCalledWith(
      DEVICE_A,
      'rollback_patches',
      {
        patchIds: [PATCH_ID],
        patches: [
          {
            id: PATCH_ID,
            source: 'apple',
            externalId: 'apple:example-patch',
            title: 'Example Patch'
          }
        ],
        reason: 'Rollback validation'
      },
      { userId: USER_ID, preferHeartbeat: false }
    );
    expect(insertValues).toHaveBeenCalledWith([
      {
        deviceId: DEVICE_A,
        patchId: PATCH_ID,
        reason: 'Rollback validation',
        status: 'pending',
        initiatedBy: USER_ID
      }
    ]);
  });

  it('reports offline rollback devices as failed without persisting rollback rows', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(selectWhereLimitResult([
        {
          id: PATCH_ID,
          source: 'apple',
          externalId: 'apple:example-patch',
          title: 'Example Patch'
        }
      ]) as any)
      .mockReturnValueOnce(selectLeftJoinWhereResult([
        { id: DEVICE_A, orgId: ACCESSIBLE_ORG_ID, siteId: null, observationId: 'dp-a' }
      ]) as any);

    vi.mocked(queueCommandForExecution).mockResolvedValue({
      error: 'Device is offline, cannot execute command'
    } as any);

    const res = await app.request(`/patches/${PATCH_ID}/rollback`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        reason: 'Offline rollback',
        scheduleType: 'immediate',
        deviceIds: [DEVICE_A]
      })
    });

    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.success).toBe(false);
    expect(body.queuedCommandIds).toEqual([]);
    expect(body.dispatchedCommandIds).toEqual([]);
    expect(body.pendingCommandIds).toEqual([]);
    expect(body.failedDeviceIds).toEqual([DEVICE_A]);
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('reports mixed rollback dispatch results and persists only queued commands', async () => {
    const insertValues = vi.fn().mockResolvedValue(undefined);
    vi.mocked(db.select)
      .mockReturnValueOnce(selectWhereLimitResult([
        {
          id: PATCH_ID,
          source: 'apple',
          externalId: 'apple:example-patch',
          title: 'Example Patch'
        }
      ]) as any)
      .mockReturnValueOnce(selectLeftJoinWhereResult([
        { id: DEVICE_A, orgId: ACCESSIBLE_ORG_ID, siteId: null, observationId: 'dp-a' },
        { id: DEVICE_C, orgId: ACCESSIBLE_ORG_ID, siteId: null, observationId: 'dp-c' },
        { id: DEVICE_D, orgId: ACCESSIBLE_ORG_ID, siteId: null, observationId: 'dp-d' }
      ]) as any);

    vi.mocked(queueCommandForExecution).mockImplementation(async (deviceId: string) => {
      if (deviceId === DEVICE_A) {
        return { command: { id: 'cmd-sent', status: 'sent' } } as any;
      }
      if (deviceId === DEVICE_C) {
        return { command: { id: 'cmd-pending', status: 'pending' } } as any;
      }
      throw new Error('queue failed');
    });
    vi.mocked(db.insert).mockReturnValue({
      values: insertValues
    } as any);

    const res = await app.request(`/patches/${PATCH_ID}/rollback`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        reason: 'Mixed rollback',
        scheduleType: 'immediate',
        deviceIds: [DEVICE_A, DEVICE_C, DEVICE_D]
      })
    });

    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.success).toBe(false);
    expect(body.queuedCommandIds).toEqual(['cmd-sent', 'cmd-pending']);
    expect(body.dispatchedCommandIds).toEqual(['cmd-sent']);
    expect(body.pendingCommandIds).toEqual(['cmd-pending']);
    expect(body.failedDeviceIds).toEqual([DEVICE_D]);
    expect(insertValues).toHaveBeenCalledWith([
      {
        deviceId: DEVICE_A,
        patchId: PATCH_ID,
        reason: 'Mixed rollback',
        status: 'pending',
        initiatedBy: USER_ID
      },
      {
        deviceId: DEVICE_C,
        patchId: PATCH_ID,
        reason: 'Mixed rollback',
        status: 'pending',
        initiatedBy: USER_ID
      }
    ]);
  });

  it('marks rollback audit failure when all rollback queue attempts fail', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(selectWhereLimitResult([
        {
          id: PATCH_ID,
          source: 'apple',
          externalId: 'apple:example-patch',
          title: 'Example Patch'
        }
      ]) as any)
      .mockReturnValueOnce(selectLeftJoinWhereResult([
        { id: DEVICE_A, orgId: ACCESSIBLE_ORG_ID, siteId: null, observationId: 'dp-a' },
        { id: DEVICE_C, orgId: ACCESSIBLE_ORG_ID, siteId: null, observationId: 'dp-c' }
      ]) as any);

    vi.mocked(queueCommandForExecution).mockResolvedValue({
      error: 'Device is offline, cannot execute command'
    } as any);

    const res = await app.request(`/patches/${PATCH_ID}/rollback`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        reason: 'All failed rollback',
        scheduleType: 'immediate',
        deviceIds: [DEVICE_A, DEVICE_C]
      })
    });

    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.success).toBe(false);
    expect(body.queuedCommandIds).toEqual([]);
    expect(body.dispatchedCommandIds).toEqual([]);
    expect(body.pendingCommandIds).toEqual([]);
    expect(body.failedDeviceIds).toEqual([DEVICE_A, DEVICE_C]);
    expect(db.insert).not.toHaveBeenCalled();
    expect(writeRouteAudit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        orgId: ACCESSIBLE_ORG_ID,
        action: 'patch.rollback',
        resourceType: 'patch',
        resourceId: PATCH_ID,
        resourceName: 'Example Patch',
        result: 'failure',
        details: expect.objectContaining({
          queuedCommandIds: [],
          dispatchedCommandIds: [],
          pendingCommandIds: [],
          failedDeviceIds: [DEVICE_A, DEVICE_C]
        })
      })
    );
  });

  it('binds explicit rollback targets to each device\'s own installed observation (#5565)', async () => {
    const insertValues = vi.fn().mockResolvedValue(undefined);
    const observationWhere = vi.fn().mockResolvedValue([
      { id: DEVICE_A, orgId: ACCESSIBLE_ORG_ID, siteId: null, observationId: 'dp-a' },
      // DEVICE_C exists and is accessible but has no `installed` observation of
      // this patch — it must be skipped, not sent a rollback for a patch it
      // never reported.
      { id: DEVICE_C, orgId: ACCESSIBLE_ORG_ID, siteId: null, observationId: null },
      // DEVICE_B is outside the caller's org and also lacks the patch: it must
      // be reported as inaccessible, never as not-installed (no install-state
      // disclosure for devices the caller cannot reach).
      { id: DEVICE_B, orgId: BLOCKED_ORG_ID, siteId: null, observationId: null }
    ]);
    const observationLeftJoin = vi.fn().mockReturnValue({ where: observationWhere });
    // The direct `where` member keeps this boundary test runnable against the
    // vulnerable baseline, which selected devices without any observation join.
    const observationFrom = vi.fn().mockReturnValue({
      leftJoin: observationLeftJoin,
      where: observationWhere
    });
    vi.mocked(db.select)
      .mockReturnValueOnce(selectWhereLimitResult([
        { id: PATCH_ID, source: 'apple', externalId: 'apple:example-patch', title: 'Example Patch' }
      ]) as any)
      .mockReturnValueOnce({ from: observationFrom } as any);
    vi.mocked(queueCommandForExecution).mockResolvedValue({
      command: { id: 'cmd-rollback-bound', status: 'sent' }
    } as any);
    vi.mocked(db.insert).mockReturnValue({ values: insertValues } as any);

    const res = await app.request(`/patches/${PATCH_ID}/rollback`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        scheduleType: 'immediate',
        deviceIds: [DEVICE_A, DEVICE_B, DEVICE_C, DEVICE_D]
      })
    });

    expect(res.status).toBe(200);
    const body = await res.json();

    expect(observationLeftJoin).toHaveBeenCalledWith(devicePatches, expect.anything());
    const joinOn = JSON.stringify(observationLeftJoin.mock.calls[0]?.[1]);
    expect(joinOn).toContain(PATCH_ID);
    expect(joinOn).toContain('installed');

    expect(body.deviceCount).toBe(1);
    expect(body.queuedCommandIds).toEqual(['cmd-rollback-bound']);
    expect(body.skipped.notInstalledDeviceIds).toEqual([DEVICE_C]);
    expect(body.skipped.inaccessibleDeviceIds).toEqual([DEVICE_B]);
    expect(body.skipped.missingDeviceIds).toEqual([DEVICE_D]);
    expect(queueCommandForExecution).toHaveBeenCalledTimes(1);
    expect(queueCommandForExecution).toHaveBeenCalledWith(
      DEVICE_A,
      'rollback_patches',
      expect.objectContaining({ patchIds: [PATCH_ID] }),
      { userId: USER_ID, preferHeartbeat: false }
    );
    expect(insertValues).toHaveBeenCalledWith([
      expect.objectContaining({ deviceId: DEVICE_A, patchId: PATCH_ID })
    ]);
  });

  it('returns 404 when none of the requested devices has the patch installed (#5565)', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(selectWhereLimitResult([
        { id: PATCH_ID, source: 'apple', externalId: 'apple:example-patch', title: 'Example Patch' }
      ]) as any)
      .mockReturnValueOnce(selectLeftJoinWhereResult([
        { id: DEVICE_A, orgId: ACCESSIBLE_ORG_ID, siteId: null, observationId: null }
      ]) as any);

    const res = await app.request(`/patches/${PATCH_ID}/rollback`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ scheduleType: 'immediate', deviceIds: [DEVICE_A] })
    });

    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.skipped.notInstalledDeviceIds).toEqual([DEVICE_A]);
    expect(queueCommandForExecution).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('rejects scheduled rollback until scheduler support is implemented', async () => {
    const res = await app.request(`/patches/${PATCH_ID}/rollback`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        scheduleType: 'scheduled',
        scheduledTime: '2026-02-08T12:00:00.000Z'
      })
    });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain('Scheduled rollback');
  });

  it('allows partner bulk approve when partnerId is provided (asserts db.execute path)', async () => {
    mockAuthState.scope = 'partner';
    mockAuthState.orgId = null;
    mockAuthState.partnerId = PARTNER_ID;
    mockAuthState.partnerOrgAccess = 'all';
    mockAuthState.accessibleOrgIds = [ACCESSIBLE_ORG_ID];

    const res = await app.request('/patches/bulk-approve', {
      method: 'POST',
      headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        partnerId: PARTNER_ID,
        patchIds: [PATCH_ID],
        note: 'Approve for partner'
      })
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.approved).toEqual([PATCH_ID]);
    expect(body.failed).toEqual([]);

    // upsertPatchApproval uses raw SQL via db.execute(sql`...`) — NOT
    // db.insert(...).values(...).onConflictDoUpdate(...). The prior version
    // of these tests mocked db.insert, which silently never got called.
    // (#821: tests mock db.insert but code uses db.execute.)
    expect(db.execute).toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();

    // Inspect the sql tag payload. The mock at line 26 turns the `sql`
    // template tag into { strings, values }, so the bound parameters are
    // directly observable on the first arg to db.execute.
    const executeMock = vi.mocked(db.execute);
    const lastCall = executeMock.mock.calls[executeMock.mock.calls.length - 1]!;
    const sqlPayload = lastCall[0] as unknown as { strings: TemplateStringsArray; values: unknown[] };
    expect(sqlPayload.values).toContain(PARTNER_ID);
    expect(sqlPayload.values).toContain(PATCH_ID);
    expect(sqlPayload.values).toContain('approved');
    // approvedAt is bound as an ISO string (PR #814 fix; postgres-js bind
    // step rejects Date instances). helpers.ts binds order is:
    //   [partnerId, patchId, ringId, status, approvedBy, approvedAtIso,
    //    deferUntilIso, notes, NIL_UUID]
    // — so the ISO timestamp lives at values[5]. Assert that, AND scan to
    // catch regressions if the bind order shifts.
    const approvedAt = sqlPayload.values[5];
    expect(typeof approvedAt).toBe('string');
    expect(approvedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
    // Regression-safety: no raw Date instance survived to the bind layer.
    expect(sqlPayload.values.some((v) => v instanceof Date)).toBe(false);
  });

  it('falls back to query-param partnerId for partner bulk approve when body omits it (#814 fallback path)', async () => {
    mockAuthState.scope = 'partner';
    mockAuthState.orgId = null;
    mockAuthState.partnerId = PARTNER_ID;
    mockAuthState.partnerOrgAccess = 'all';
    mockAuthState.accessibleOrgIds = [ACCESSIBLE_ORG_ID];

    const res = await app.request(`/patches/bulk-approve?partnerId=${PARTNER_ID}`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        patchIds: [PATCH_ID],
        note: 'Query-param partnerId'
      })
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.approved).toEqual([PATCH_ID]);
    // Verify the query-param partner made it through to the SQL bind, not just
    // that the request succeeded — a default-partner bug would also 200 here.
    const executeMock = vi.mocked(db.execute);
    const lastCall = executeMock.mock.calls[executeMock.mock.calls.length - 1]!;
    const sqlPayload = lastCall[0] as unknown as { values: unknown[] };
    expect(sqlPayload.values).toContain(PARTNER_ID);
  });

  it('uses the ring partner for bulk approve instead of the ambient partnerId query', async () => {
    const OTHER_PARTNER_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    mockAuthState.scope = 'system';
    mockAuthState.orgId = null;
    mockAuthState.partnerId = null;
    mockAuthState.accessibleOrgIds = null;

    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([{ partnerId: PARTNER_ID }])
        })
      })
    } as any);

    const res = await app.request(`/patches/bulk-approve?partnerId=${OTHER_PARTNER_ID}`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ringId: RING_ID,
        patchIds: [PATCH_ID],
        note: 'Approve for selected ring'
      })
    });

    expect(res.status).toBe(200);
    const executeMock = vi.mocked(db.execute);
    const lastCall = executeMock.mock.calls[executeMock.mock.calls.length - 1]!;
    const sqlPayload = lastCall[0] as unknown as { values: unknown[] };
    expect(sqlPayload.values).toContain(PARTNER_ID);
    expect(sqlPayload.values).not.toContain(OTHER_PARTNER_ID);
    expect(sqlPayload.values).toContain(RING_ID);
  });

  it('rejects partner bulk approve with 403 when partnerId does not match the token', async () => {
    const OTHER_PARTNER_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    mockAuthState.scope = 'partner';
    mockAuthState.orgId = null;
    mockAuthState.partnerId = PARTNER_ID;
    mockAuthState.accessibleOrgIds = [ACCESSIBLE_ORG_ID];

    const res = await app.request('/patches/bulk-approve', {
      method: 'POST',
      headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        partnerId: OTHER_PARTNER_ID,
        patchIds: [PATCH_ID],
        note: 'Cross-partner attempt'
      })
    });

    expect(res.status).toBe(403);
    // The partner gate fires before the SQL write — confirm we never got to the DB.
    expect(db.execute).not.toHaveBeenCalled();
  });

  it('allows system patch approve when partnerId is provided (asserts db.execute path + ISO date)', async () => {
    mockAuthState.scope = 'system';
    mockAuthState.orgId = null;
    mockAuthState.partnerId = null;
    mockAuthState.accessibleOrgIds = null;

    const res = await app.request(`/patches/${PATCH_ID}/approve`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        partnerId: PARTNER_ID,
        note: 'System approval'
      })
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.id).toBe(PATCH_ID);
    expect(body.status).toBe('approved');

    expect(db.execute).toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
    const executeMock = vi.mocked(db.execute);
    const lastCall = executeMock.mock.calls[executeMock.mock.calls.length - 1]!;
    const sqlPayload = lastCall[0] as unknown as { values: unknown[] };
    expect(sqlPayload.values).toContain(PARTNER_ID);
    expect(typeof sqlPayload.values[5]).toBe('string');
    expect(sqlPayload.values.some((v) => v instanceof Date)).toBe(false);
  });

  it('surfaces partner-wide approval statuses in the all-orgs view with no orgId (issue #2597)', async () => {
    // Reproduces the bug: a partner user in the "All orgs" view approves a patch
    // (partner-wide, ring_id NULL). The write persists, but GET /patches sends no
    // ?orgId, so the read previously gated the approval lookup on query.orgId and
    // returned every patch as 'pending' on reload. The fix reads approvals for the
    // caller's own token partner when no orgId is supplied.
    mockAuthState.scope = 'partner';
    mockAuthState.orgId = null;
    mockAuthState.partnerId = PARTNER_ID;
    mockAuthState.accessibleOrgIds = [ACCESSIBLE_ORG_ID];

    let approvalWhere: unknown;
    vi.mocked(db.select)
      .mockReturnValueOnce(selectPatchListResult([
        {
          id: PATCH_ID,
          title: 'Windows Cumulative Update',
          description: null,
          source: 'microsoft',
          severity: 'critical',
          category: 'system',
          osTypes: ['windows'],
          inferredOs: null,
          releaseDate: null,
          requiresReboot: false,
          downloadSizeMb: null,
          createdAt: new Date('2026-02-07T00:00:00.000Z')
        }
      ]) as any)
      .mockReturnValueOnce(selectWhereResult([{ count: 1 }]) as any)
      .mockReturnValueOnce(selectSourceCountsResult() as any)
      .mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockImplementation((cond: unknown) => {
            approvalWhere = cond;
            return Promise.resolve([{ patchId: PATCH_ID, status: 'approved' }]);
          })
        })
      } as any);

    const res = await app.request('/patches', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' }
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toHaveLength(1);
    // Before the fix this was 'pending' because the approval read was skipped.
    expect(body.data[0].approvalStatus).toBe('approved');
    // The partner-axis read runs through the system-context escape (patch_approvals
    // is invisible in a partner request context otherwise).
    expect(withSystemDbAccessContext).toHaveBeenCalled();
    // The filter must bind the caller's OWN token partner to the partnerId COLUMN
    // — not merely appear somewhere in the WHERE. The mocked eq/and yield
    // { op:'and', conditions: [{ op:'eq', left, right }] }.
    expect(approvalWhere).toEqual({
      op: 'and',
      conditions: [{ op: 'eq', left: 'patchApprovals.partnerId', right: PARTNER_ID }]
    });
  });

  it('does not read partner-wide approvals for an org-scoped caller with no orgId', async () => {
    // Tenant-isolation guard for the #2597 fix: an org-scoped token can carry a
    // partnerId, but patch_approvals is partner-axis. With no ?orgId the approval
    // read must be skipped entirely (org users manage nothing at partner scope),
    // so the patch stays 'pending' and patch_approvals is never queried.
    mockAuthState.scope = 'organization';
    mockAuthState.orgId = ACCESSIBLE_ORG_ID;
    mockAuthState.partnerId = PARTNER_ID;
    mockAuthState.accessibleOrgIds = [ACCESSIBLE_ORG_ID];

    vi.mocked(db.select)
      .mockReturnValueOnce(selectPatchListResult([
        {
          id: PATCH_ID,
          title: 'Windows Cumulative Update',
          description: null,
          source: 'microsoft',
          severity: 'critical',
          category: 'system',
          osTypes: ['windows'],
          inferredOs: null,
          releaseDate: null,
          requiresReboot: false,
          downloadSizeMb: null,
          createdAt: new Date('2026-02-07T00:00:00.000Z')
        }
      ]) as any)
      .mockReturnValueOnce(selectWhereResult([{ count: 1 }]) as any)
      .mockReturnValueOnce(selectSourceCountsResult() as any);

    const res = await app.request('/patches', {
      method: 'GET',
      headers: { Authorization: 'Bearer token' }
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data[0].approvalStatus).toBe('pending');
    // The contract: the partner-axis approvals read must NOT fire for an
    // org-scoped caller. Assert the system-context escape was never entered
    // (states the isolation guarantee directly, rather than counting selects).
    expect(withSystemDbAccessContext).not.toHaveBeenCalled();
  });

  // #7663: patch_approvals carries an own-partner SELECT branch (#7662), so a
  // caller whose ambient RLS context already covers the partner must read it on
  // the request's own connection. runOutsideDbContext + withSystemDbAccessContext
  // checks out a SECOND pooled connection while the request transaction holds
  // the first — the hold-and-wait pool-deadlock shape.
  describe('patch_approvals reads stay on the request connection (#7663)', () => {
    const PATCH_ROW = {
      id: PATCH_ID,
      title: 'Windows Cumulative Update',
      description: null,
      source: 'microsoft',
      severity: 'critical',
      category: 'system',
      osTypes: ['windows'],
      inferredOs: null,
      releaseDate: null,
      requiresReboot: false,
      downloadSizeMb: null,
      createdAt: new Date('2026-02-07T00:00:00.000Z')
    };

    function mockPatchListWithApprovals(approvals: unknown[]) {
      let approvalWhere: unknown;
      vi.mocked(db.select)
        .mockReturnValueOnce(selectPatchListResult([PATCH_ROW]) as any)
        .mockReturnValueOnce(selectWhereResult([{ count: 1 }]) as any)
        .mockReturnValueOnce(selectSourceCountsResult() as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockImplementation((cond: unknown) => {
              approvalWhere = cond;
              return Promise.resolve(approvals);
            })
          })
        } as any);
      return () => approvalWhere;
    }

    it('list: a partner context covering the partner reads approvals in place', async () => {
      mockAuthState.scope = 'partner';
      mockAuthState.orgId = null;
      mockAuthState.partnerId = PARTNER_ID;
      mockAuthState.accessibleOrgIds = [ACCESSIBLE_ORG_ID];
      vi.mocked(getCurrentDbAccessContext).mockReturnValue({
        scope: 'partner',
        orgId: null,
        accessibleOrgIds: [ACCESSIBLE_ORG_ID],
        accessiblePartnerIds: [PARTNER_ID],
        userId: USER_ID,
        currentPartnerId: PARTNER_ID,
      } as any);
      const approvalWhere = mockPatchListWithApprovals([{ patchId: PATCH_ID, status: 'approved' }]);

      const res = await app.request('/patches', { method: 'GET', headers: { Authorization: 'Bearer token' } });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data[0].approvalStatus).toBe('approved');
      expect(approvalWhere()).toEqual({
        op: 'and',
        conditions: [{ op: 'eq', left: 'patchApprovals.partnerId', right: PARTNER_ID }]
      });
      expect(runOutsideDbContext).not.toHaveBeenCalled();
      expect(withSystemDbAccessContext).not.toHaveBeenCalled();
    });

    it('list: a context that cannot see the partner still takes the system escape', async () => {
      // Fallback contract: an ambient context for ANOTHER partner (or none) must
      // not read in place — RLS would silently return zero rows (#2822).
      mockAuthState.scope = 'partner';
      mockAuthState.orgId = null;
      mockAuthState.partnerId = PARTNER_ID;
      mockAuthState.accessibleOrgIds = [ACCESSIBLE_ORG_ID];
      vi.mocked(getCurrentDbAccessContext).mockReturnValue({
        scope: 'partner',
        orgId: null,
        accessibleOrgIds: [ACCESSIBLE_ORG_ID],
        accessiblePartnerIds: ['99999999-9999-4999-8999-999999999999'],
        userId: USER_ID,
        currentPartnerId: '99999999-9999-4999-8999-999999999999',
      } as any);
      mockPatchListWithApprovals([{ patchId: PATCH_ID, status: 'approved' }]);

      const res = await app.request('/patches', { method: 'GET', headers: { Authorization: 'Bearer token' } });

      expect(res.status).toBe(200);
      expect((await res.json()).data[0].approvalStatus).toBe('approved');
      expect(runOutsideDbContext).toHaveBeenCalledTimes(1);
      expect(withSystemDbAccessContext).toHaveBeenCalledTimes(1);
    });

    it('compliance: an org user on its own partner ring reads both approval sets in place', async () => {
      // Org-scoped token: accessiblePartnerIds is [] but currentPartnerId is the
      // org's own partner, which is exactly what the own-partner SELECT branch keys on.
      mockAuthState.scope = 'organization';
      mockAuthState.orgId = ACCESSIBLE_ORG_ID;
      mockAuthState.partnerId = PARTNER_ID;
      mockAuthState.accessibleOrgIds = [ACCESSIBLE_ORG_ID];
      vi.mocked(getCurrentDbAccessContext).mockReturnValue({
        scope: 'organization',
        orgId: ACCESSIBLE_ORG_ID,
        accessibleOrgIds: [ACCESSIBLE_ORG_ID],
        accessiblePartnerIds: [],
        userId: USER_ID,
        currentPartnerId: PARTNER_ID,
      } as any);

      const approvalWheres: unknown[] = [];
      const approvalRead = (rows: unknown[]) => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockImplementation((cond: unknown) => {
            approvalWheres.push(cond);
            return Promise.resolve(rows);
          })
        })
      });
      const groupBy = vi.fn().mockResolvedValue([{ status: 'pending', count: 1 }]);
      const innerJoin = vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ groupBy }) });
      const breakdownOrderBy = vi.fn().mockResolvedValue([]);
      const breakdownInnerJoin1 = vi.fn().mockReturnValue({
        innerJoin: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            groupBy: vi.fn().mockReturnValue({ having: vi.fn().mockReturnValue({ orderBy: breakdownOrderBy }) })
          })
        })
      });
      const severityInnerJoin = vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({ groupBy: vi.fn().mockResolvedValue([]) })
      });

      vi.mocked(db.select)
        // ring lookup (patch_policies own-partner branch, request context)
        .mockReturnValueOnce(selectWhereLimitResult([{ partnerId: PARTNER_ID }]) as any)
        // org device IDs
        .mockReturnValueOnce(selectWhereResult([{ id: DEVICE_A }]) as any)
        // ring-approved patch scope (patch_approvals)
        .mockReturnValueOnce(approvalRead([{ patchId: PATCH_ID }]) as any)
        // candidatePatchRows
        .mockReturnValueOnce(selectWhereResult([{ patchId: PATCH_ID }]) as any)
        // approved-patch pre-fetch (patch_approvals)
        .mockReturnValueOnce(approvalRead([{ patchId: PATCH_ID }]) as any)
        // status counts / device breakdown / severity counts
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ innerJoin }) } as any)
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ innerJoin: breakdownInnerJoin1 }) } as any)
        .mockReturnValueOnce({ from: vi.fn().mockReturnValue({ innerJoin: severityInnerJoin }) } as any);

      const res = await app.request(`/patches/compliance?ringId=${RING_ID}`, {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      // Both patch_approvals reads ran, each pinned to the ring's partner.
      expect(approvalWheres).toHaveLength(2);
      for (const where of approvalWheres) {
        expect((where as { conditions: unknown[] }).conditions).toContainEqual(
          { op: 'eq', left: 'patchApprovals.partnerId', right: PARTNER_ID }
        );
      }
      expect(runOutsideDbContext).not.toHaveBeenCalled();
      expect(withSystemDbAccessContext).not.toHaveBeenCalled();
    });
  });
});
