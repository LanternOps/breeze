import { findPartnerOwnedGroupIds } from '../services/deviceGroupOwnership';
vi.mock('../services/deviceGroupOwnership', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/deviceGroupOwnership')>()),
  findPartnerOwnedGroupIds: vi.fn(async () => [] as string[]),
}));
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import { deploymentRoutes } from './deployments';

const DEPLOYMENT_ID_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const DEPLOYMENT_ID_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const DEVICE_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const ORG_ID = '11111111-1111-1111-1111-111111111111';
const ORG_ID_2 = '22222222-2222-2222-2222-222222222222';
const PARTNER_ID = '33333333-3333-3333-3333-333333333333';

vi.mock('../services', () => ({}));
// The execution-target judge's verdicts are covered by its own suites; here the
// gate's answer is given (allow everything unless a test says otherwise).
vi.mock('../services/executionTargetGating', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/executionTargetGating')>(),
  resolveExecutionSafeGroupIds: vi.fn(async (groupIds: string[]) => ({ allowedGroupIds: [...groupIds], refusedGroups: [] })),
}));
import { resolveExecutionSafeGroupIds } from '../services/executionTargetGating';

vi.mock('../services/auditEvents', () => ({
  writeRouteAudit: vi.fn()
}));

vi.mock('../services/deploymentEngine', () => ({
  initializeDeployment: vi.fn().mockResolvedValue({ success: true, deviceCount: 5 }),
  getDeploymentProgress: vi.fn().mockResolvedValue({
    total: 5,
    pending: 3,
    running: 1,
    completed: 1,
    failed: 0,
    skipped: 0
  }),
  pauseDeployment: vi.fn().mockResolvedValue(undefined),
  resumeDeployment: vi.fn().mockResolvedValue(undefined),
  cancelDeployment: vi.fn().mockResolvedValue(undefined),
  incrementRetryCount: vi.fn().mockResolvedValue({ canRetry: true, retryCount: 1 })
}));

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
}));

vi.mock('../db/schema', () => ({
  deployments: {
    id: 'id',
    orgId: 'orgId',
    name: 'name',
    type: 'type',
    payload: 'payload',
    targetType: 'targetType',
    targetConfig: 'targetConfig',
    schedule: 'schedule',
    rolloutConfig: 'rolloutConfig',
    status: 'status',
    createdBy: 'createdBy',
    createdAt: 'createdAt',
    startedAt: 'startedAt',
    completedAt: 'completedAt'
  },
  deploymentDevices: {
    id: 'id',
    deploymentId: 'deploymentId',
    deviceId: 'deviceId',
    batchNumber: 'batchNumber',
    status: 'status',
    retryCount: 'retryCount',
    maxRetries: 'maxRetries',
    startedAt: 'startedAt',
    completedAt: 'completedAt',
    result: 'result'
  },
  devices: {
    id: 'devices.id',
    orgId: 'devices.orgId',
    hostname: 'hostname',
    displayName: 'displayName'
  },
  deviceGroups: {
    id: 'deviceGroups.id',
    orgId: 'deviceGroups.orgId',
    partnerId: 'deviceGroups.partnerId',
    siteId: 'deviceGroups.siteId'
  }
}));

vi.mock('../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', {
      user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
      scope: 'organization',
      orgId: '11111111-1111-1111-1111-111111111111',
      partnerId: null,
      accessibleOrgIds: ['11111111-1111-1111-1111-111111111111'],
      canAccessOrg: (orgId: string) => orgId === '11111111-1111-1111-1111-111111111111'
    });
    return next();
  }),
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermission: vi.fn(() => async (_c: any, next: any) => next()),
  // The MFA gate added in this PR on create/update/delete. Built once at import
  // time, so it consults a mutable global flag: tests flip `__denyMfa` to assert
  // a request without satisfied MFA gets 403. Default (false) keeps the existing
  // happy-path tests passing.
  requireMfa: vi.fn(() => async (_c: any, next: any) => {
    if ((globalThis as any).__denyMfa) {
      return _c.json({ error: 'MFA required' }, 403);
    }
    await next();
  })
}));

import { db } from '../db';
import { authMiddleware } from '../middleware/auth';
import { initializeDeployment, getDeploymentProgress, pauseDeployment, cancelDeployment, incrementRetryCount } from '../services/deploymentEngine';

function makeDeployment(overrides: Record<string, unknown> = {}) {
  return {
    id: DEPLOYMENT_ID_1,
    orgId: ORG_ID,
    name: 'Deploy Agent v2.5',
    type: 'agent_update',
    payload: { version: '2.5.0' },
    targetType: 'devices',
    targetConfig: { type: 'devices', deviceIds: [DEVICE_ID] },
    schedule: null,
    rolloutConfig: { type: 'immediate', respectMaintenanceWindows: false },
    status: 'draft',
    createdBy: 'user-123',
    createdAt: new Date('2026-01-01'),
    startedAt: null,
    completedAt: null,
    ...overrides
  };
}

const validCreatePayload = {
  name: 'Deploy Agent v2.5',
  type: 'agent_update',
  payload: { version: '2.5.0' },
  targetType: 'devices' as const,
  targetConfig: { type: 'devices' as const, deviceIds: [DEVICE_ID] },
  rolloutConfig: { type: 'immediate' as const, respectMaintenanceWindows: false }
};


// Scans a captured drizzle condition (SQL chunks carry the raw parameter
// values) for a value, guarding against cycles in chunk objects.
function deepIncludes(value: unknown, needle: string, seen = new Set<unknown>()): boolean {
  if (value === needle) return true;
  if (typeof value === 'string') return value.includes(needle);
  if (value && typeof value === 'object') {
    if (seen.has(value)) return false;
    seen.add(value);
    if (Array.isArray(value)) {
      return value.some((item) => deepIncludes(item, needle, seen));
    }
    return Object.values(value).some((item) => deepIncludes(item, needle, seen));
  }
  return false;
}

describe('deployment routes', () => {
  it.each(['POST', 'PUT'])('refuses partner group deployment targets without persisting (%s)', async (method) => {
    const groupId = '77777777-7777-4777-8777-777777777777';
    vi.mocked(findPartnerOwnedGroupIds).mockResolvedValueOnce([groupId]);

    const res = await app.request(method === 'POST' ? '/deployments' : `/deployments/${DEPLOYMENT_ID_1}`, {
      method, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({name:'Deploy',type:'script',payload:{},targetType:'groups',targetConfig:{type:'groups',groupIds:[groupId]},rolloutConfig:{type:'immediate'}}),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'PARTNER_GROUP_TARGET_UNSUPPORTED', groupIds: [groupId] });
    expect(db.insert).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
    expect(findPartnerOwnedGroupIds).toHaveBeenCalledWith([groupId]);
  });

  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
      c.set('auth', {
        user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
        scope: 'organization',
        orgId: ORG_ID,
        partnerId: null,
        accessibleOrgIds: [ORG_ID],
        canAccessOrg: (orgId: string) => orgId === ORG_ID
      });
      return next();
    });
    app = new Hono();
    app.route('/deployments', deploymentRoutes);
  });

  // ----------------------------------------------------------------
  // GET / - List deployments
  // ----------------------------------------------------------------
  describe('GET /deployments', () => {
    it('should list deployments with pagination', async () => {
      const deps = [makeDeployment(), makeDeployment({ id: DEPLOYMENT_ID_2, name: 'Deploy Patch' })];
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([{ count: 2 }])
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              orderBy: vi.fn().mockReturnValue({
                limit: vi.fn().mockReturnValue({
                  offset: vi.fn().mockResolvedValue(deps)
                })
              })
            })
          })
        } as any);

      const res = await app.request('/deployments', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(2);
      expect(body.total).toBe(2);
    });

    it('should filter by status', async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([{ count: 1 }])
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              orderBy: vi.fn().mockReturnValue({
                limit: vi.fn().mockReturnValue({
                  offset: vi.fn().mockResolvedValue([makeDeployment({ status: 'completed' })])
                })
              })
            })
          })
        } as any);

      const res = await app.request('/deployments?status=completed', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(1);
    });

    it('should return empty for org with no orgId', async () => {
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
          scope: 'organization',
          orgId: null,
          partnerId: null,
          accessibleOrgIds: [],
          canAccessOrg: () => false
        });
        return next();
      });

      const res = await app.request('/deployments', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toEqual([]);
      expect(body.total).toBe(0);
    });
  });

  // ----------------------------------------------------------------
  // POST / - Create deployment
  // ----------------------------------------------------------------
  describe('POST /deployments', () => {
    it('should create a deployment in draft status', async () => {
      // All listed ids belong to the org, so the shared ownership check in
      // createDraftDeployment passes (own device row returned) and the insert
      // runs.
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([{ id: DEVICE_ID }])
        })
      } as any);
      vi.mocked(db.insert).mockReturnValueOnce({
        values: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([makeDeployment()])
        })
      } as any);

      const res = await app.request('/deployments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify(validCreatePayload)
      });

      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.data.id).toBe(DEPLOYMENT_ID_1);
      expect(body.data.status).toBe('draft');
    });

    it('answers 400 FILTER_TOO_LARGE for a filter target of 501 conditions, without persisting', async () => {
      const filter = { operator: 'AND', conditions: Array.from({ length: 501 }, () => ({ field: 'osType', operator: 'equals', value: 'windows' })) };

      const res = await app.request('/deployments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ ...validCreatePayload, targetType: 'filter', targetConfig: { type: 'filter', filter } })
      });

      expect(res.status).toBe(400);
      expect((await res.json()).code).toBe('FILTER_TOO_LARGE');
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('refuses a filter target the full check refuses, as sent, before anything is written (#14387)', async () => {
      const filter = { operator: 'AND', conditions: [{ field: 'lastSeenAt', operator: 'between', value: { from: '2026-02-30', to: '2026-04-01' } }] };

      const res = await app.request('/deployments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ ...validCreatePayload, targetType: 'filter', targetConfig: { type: 'filter', filter } })
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toBe('Invalid filter conditions');
      expect(JSON.stringify(body.details)).toContain('2026-02-30');
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('should return 403 when MFA is not satisfied', async () => {
      (globalThis as any).__denyMfa = true;
      try {
        const res = await app.request('/deployments', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
          body: JSON.stringify(validCreatePayload)
        });
        expect(res.status).toBe(403);
        // The MFA gate must run before any DB write.
        expect(db.insert).not.toHaveBeenCalled();
      } finally {
        (globalThis as any).__denyMfa = false;
      }
    });

    it('should reject when org user has no orgId', async () => {
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
          scope: 'organization',
          orgId: null,
          partnerId: null,
          accessibleOrgIds: [],
          canAccessOrg: () => false
        });
        return next();
      });

      const res = await app.request('/deployments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify(validCreatePayload)
      });

      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.error).toContain('Organization context required');
    });

    it('should require orgId for partner with multiple orgs', async () => {
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'user-456', email: 'partner@example.com', name: 'Partner User' },
          scope: 'partner',
          orgId: null,
          partnerId: PARTNER_ID,
          accessibleOrgIds: [ORG_ID, ORG_ID_2],
          canAccessOrg: (orgId: string) => [ORG_ID, ORG_ID_2].includes(orgId)
        });
        return next();
      });

      const res = await app.request('/deployments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify(validCreatePayload)
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toContain('orgId is required');
    });

    it('should reject partner creating deployment for inaccessible org', async () => {
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'user-456', email: 'partner@example.com', name: 'Partner User' },
          scope: 'partner',
          orgId: null,
          partnerId: PARTNER_ID,
          accessibleOrgIds: [ORG_ID],
          canAccessOrg: (orgId: string) => orgId === ORG_ID
        });
        return next();
      });

      const res = await app.request('/deployments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ ...validCreatePayload, orgId: ORG_ID_2 })
      });

      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.error).toContain('Access to this organization denied');
    });

    it('should require orgId for system scope', async () => {
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'admin-1', email: 'admin@example.com', name: 'Admin' },
          scope: 'system',
          orgId: null,
          partnerId: null,
          accessibleOrgIds: null,
          canAccessOrg: () => true
        });
        return next();
      });

      const res = await app.request('/deployments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify(validCreatePayload)
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toContain('orgId is required');
    });

    it('should validate required fields', async () => {
      const res = await app.request('/deployments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'Missing fields' })
      });

      expect(res.status).toBe(400);
    });

    // ----------------------------------------------------------------
    // Target device ownership (shared writer, three write paths)
    // ----------------------------------------------------------------
    const FOREIGN_DEVICE_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

    it('refuses a create listing a device id from another org, without persisting', async () => {
      // The org owns no device with the listed id.
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([])
        })
      } as any);

      const res = await app.request('/deployments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify(validCreatePayload)
      });

      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({
        code: 'FOREIGN_TARGET_DEVICE_IDS',
        deviceIds: [DEVICE_ID]
      });
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('lists a non-existent device id the same way as a foreign one', async () => {
      // One owned id and one that simply does not exist: only the missing one
      // is refused, so the caller can tell the two apart.
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([{ id: DEVICE_ID }])
        })
      } as any);

      const res = await app.request('/deployments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          ...validCreatePayload,
          targetConfig: { type: 'devices', deviceIds: [DEVICE_ID, FOREIGN_DEVICE_ID] }
        })
      });

      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({
        code: 'FOREIGN_TARGET_DEVICE_IDS',
        deviceIds: [FOREIGN_DEVICE_ID]
      });
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('checks a partner-scope caller against the orgId they passed', async () => {
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'user-456', email: 'partner@example.com', name: 'Partner User' },
          scope: 'partner',
          orgId: null,
          partnerId: PARTNER_ID,
          accessibleOrgIds: [ORG_ID, ORG_ID_2],
          canAccessOrg: (orgId: string) => [ORG_ID, ORG_ID_2].includes(orgId)
        });
        return next();
      });
      // The device belongs to ORG_ID, but the caller targeted ORG_ID_2: the
      // ownership query runs against the orgId THEY passed, so the id is
      // foreign for that org and the create is refused. The captured `where`
      // condition pins the ownership query to ORG_ID_2, not the device's org.
      const ownershipWhereArgs: unknown[] = [];
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn((...args: unknown[]) => {
            ownershipWhereArgs.push(...args);
            return Promise.resolve([]);
          })
        })
      } as any);

      const res = await app.request('/deployments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ ...validCreatePayload, orgId: ORG_ID_2 })
      });

      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({
        code: 'FOREIGN_TARGET_DEVICE_IDS',
        deviceIds: [DEVICE_ID]
      });
      expect(db.insert).not.toHaveBeenCalled();
      // The ownership query filtered on the orgId the caller passed.
      expect(ownershipWhereArgs).toHaveLength(1);
      expect(deepIncludes(ownershipWhereArgs[0], ORG_ID_2)).toBe(true);
      expect(deepIncludes(ownershipWhereArgs[0], ORG_ID)).toBe(false);
    });

    it('refuses a PUT replacing targetConfig with an outside device id', async () => {
      // First select: getDeploymentWithAccess. Second: the ownership check.
      vi.mocked(db.select)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([makeDeployment()])
            })
          })
        } as any)
        .mockReturnValueOnce({
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockResolvedValue([])
          })
        } as any);

      const res = await app.request(`/deployments/${DEPLOYMENT_ID_1}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          targetConfig: { type: 'devices', deviceIds: [FOREIGN_DEVICE_ID] }
        })
      });

      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({
        code: 'FOREIGN_TARGET_DEVICE_IDS',
        deviceIds: [FOREIGN_DEVICE_ID]
      });
      expect(db.update).not.toHaveBeenCalled();
    });
  });

  describe('target device ids bound', () => {
    it('rejects more than 1000 target device ids', async () => {
      const res = await app.request('/deployments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          ...validCreatePayload,
          targetConfig: { type: 'devices', deviceIds: Array.from({ length: 1001 }, () => DEVICE_ID) }
        })
      });

      expect(res.status).toBe(400);
      expect(db.insert).not.toHaveBeenCalled();
    });
  });


  describe('POST /deployments with a groups target (the save rule)', () => {
    const TARGET_GROUP_1 = 'a0000000-0000-4000-8000-000000000001';
    const TARGET_GROUP_2 = 'a0000000-0000-4000-8000-000000000002';
    const groupsPayload = () => ({ ...validCreatePayload, targetType: 'groups', targetConfig: { type: 'groups', groupIds: [TARGET_GROUP_1, TARGET_GROUP_2] } });
    // The disclosure rule's read of the refused groups and their cause groups (groupRefusalDisclosure.ts).
    const groupRead = (rows: Array<Record<string, unknown>>) => vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(rows) }),
    } as any);
    const group2Row = { id: TARGET_GROUP_2, orgId: ORG_ID, partnerId: null, siteId: null };

    it('answers 400 GROUP_TARGET_BROKEN with the reason for a group with a broken definition, writing nothing', async () => {
      vi.mocked(resolveExecutionSafeGroupIds).mockResolvedValueOnce({
        allowedGroupIds: [TARGET_GROUP_1],
        refusedGroups: [{ id: TARGET_GROUP_2, refusedFields: [], reason: 'cycle', causeGroupId: TARGET_GROUP_2 }],
      });
      groupRead([group2Row]);
      const res = await app.request('/deployments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify(groupsPayload()),
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({
        code: 'GROUP_TARGET_BROKEN',
        groupIds: [TARGET_GROUP_2],
        groups: [{ groupId: TARGET_GROUP_2, reason: 'cycle', causeGroupId: TARGET_GROUP_2 }],
      });
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('saves a group refused only for device-reported fields and answers with the warning', async () => {
      vi.mocked(resolveExecutionSafeGroupIds).mockResolvedValueOnce({
        allowedGroupIds: [TARGET_GROUP_1],
        refusedGroups: [{ id: TARGET_GROUP_2, refusedFields: ['hostname'], reason: 'refused_fields', causeGroupId: TARGET_GROUP_2 }],
      });
      groupRead([group2Row]);
      vi.mocked(db.insert).mockReturnValueOnce({
        values: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([makeDeployment({ targetType: 'groups' })]) }),
      } as any);
      const res = await app.request('/deployments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify(groupsPayload()),
      });
      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.data.id).toBe(DEPLOYMENT_ID_1);
      expect(body.warnings).toEqual([expect.stringContaining('hostname')]);
    });

    it('carries no warnings key when every group is allowed', async () => {
      vi.mocked(db.insert).mockReturnValueOnce({
        values: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([makeDeployment({ targetType: 'groups' })]) }),
      } as any);
      const res = await app.request('/deployments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify(groupsPayload()),
      });
      expect(res.status).toBe(201);
      expect((await res.json()).warnings).toBeUndefined();
    });
  });
});
