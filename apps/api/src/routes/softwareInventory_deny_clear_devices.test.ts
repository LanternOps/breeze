import { beforeEach, describe, expect, it, vi } from 'vitest';

// The holding-org refusal reads the org; the db mocks below do not model it.
vi.mock('../services/unassignedPool/protectedOrg', () => ({ managedOrgRefusal: vi.fn(async () => null) }));
// #9635 placement guard: its resolver-backed reads are covered on real
// Postgres by softwarePolicyTie.integration.test.ts.
vi.mock('../services/softwarePolicyCoverage', () => ({ checkDefaultListPlacement: vi.fn(async () => ({ ok: true, overrides: [] })) }));
import { Hono } from 'hono';
import { inArray } from 'drizzle-orm';

// Whether a default-list re-link brings executable rules back into force is
// covered in softwareInventoryPolicy.test.ts and configPolicyExecutableRules.test.ts.
vi.mock('../services/configPolicyExecutableRules', () => ({ defaultListLinkBringsExecutableRules: vi.fn(async () => false) }));
vi.mock('../db', () => {
  const db: Record<string, any> = {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    execute: vi.fn(),
  };
  // approve/deny/clear lock the default policy row inside db.transaction
  // (SELECT ... FOR UPDATE); the tx is the same mocked client.
  db.transaction = vi.fn(async (cb: (tx: unknown) => unknown) => cb(db));
  return {
    runOutsideDbContext: vi.fn((fn) => fn()),
    withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
    withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
    db,
  };
});

vi.mock('../db/schema', () => ({
  devices: {
    id: 'devices.id',
    orgId: 'devices.orgId',
  },
  softwareInventory: {
    deviceId: 'softwareInventory.deviceId',
    name: 'softwareInventory.name',
    vendor: 'softwareInventory.vendor',
    version: 'softwareInventory.version',
    lastSeen: 'softwareInventory.lastSeen',
  },
  softwarePolicies: {
    id: 'softwarePolicies.id',
    orgId: 'softwarePolicies.orgId',
    name: 'softwarePolicies.name',
    mode: 'softwarePolicies.mode',
    isActive: 'softwarePolicies.isActive',
    rules: 'softwarePolicies.rules',
    approvalGeneration: 'softwarePolicies.approvalGeneration',
  },
  configurationPolicies: {
    id: 'configurationPolicies.id',
    orgId: 'configurationPolicies.orgId',
    name: 'configurationPolicies.name',
    status: 'configurationPolicies.status',
  },
  configPolicyFeatureLinks: {
    configPolicyId: 'configPolicyFeatureLinks.configPolicyId',
    featureType: 'configPolicyFeatureLinks.featureType',
    featurePolicyId: 'configPolicyFeatureLinks.featurePolicyId',
    updatedAt: 'configPolicyFeatureLinks.updatedAt',
  },
  configPolicyAssignments: {
    configPolicyId: 'configPolicyAssignments.configPolicyId',
    level: 'configPolicyAssignments.level',
    targetId: 'configPolicyAssignments.targetId',
    priority: 'configPolicyAssignments.priority',
    assignedBy: 'configPolicyAssignments.assignedBy',
  },
}));

vi.mock('../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', {
      user: { id: 'user-1', email: 'test@example.com', name: 'Test User' },
      scope: 'organization',
      partnerId: null,
      orgId: 'org-111',
      accessibleOrgIds: ['org-111'],
      orgCondition: () => undefined,
      canAccessOrg: (id: string) => id === 'org-111',
    });
    return next();
  }),
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermission: vi.fn(() => async (_c: any, next: any) => next()),
  requireMfa: vi.fn(() => async (_c: any, next: any) => next()),
}));

vi.mock('../services/auditEvents', () => ({
  writeRouteAudit: vi.fn(),
}));

vi.mock('../services/softwarePolicyService', () => ({
  recordSoftwarePolicyAudit: vi.fn().mockResolvedValue(undefined),
}));

import { softwareInventoryRoutes } from './softwareInventory';
import { db } from '../db';
import { writeRouteAudit } from '../services/auditEvents';
import { recordSoftwarePolicyAudit } from '../services/softwarePolicyService';

const ORG_ID = 'org-111';
const POLICY_ID = '11111111-1111-1111-1111-111111111111';

/** An awaitable query result that also accepts a trailing .for('update'). */
function lockable(rows: any[]) {
  return Object.assign(Promise.resolve(rows), { for: vi.fn().mockResolvedValue(rows) });
}

/**
 * Mock helper: db.select().from().where() — resolves directly (no .limit())
 * Used by: getPolicyStatusMap, clear endpoint
 */
function mockSelectFromWhere(rows: any[]) {
  vi.mocked(db.select).mockReturnValueOnce({
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue(lockable(rows)),
    }),
  } as any);
}

/**
 * Mock helper: db.select().from().where().limit() — chained with .limit()
 * Used by: approve / deny (Default Allowlist/Blocklist lookup)
 */
function mockSelectFromWhereLimit(rows: any[]) {
  vi.mocked(db.select).mockReturnValueOnce({
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        limit: vi.fn().mockReturnValue(lockable(rows)),
      }),
    }),
  } as any);
}

/**
 * Mock helper: db.select().from().innerJoin().where() — for joined queries
 * Used by: /:name/devices count query
 */
function mockSelectFromInnerJoinWhere(rows: any[]) {
  vi.mocked(db.select).mockReturnValueOnce({
    from: vi.fn().mockReturnValue({
      innerJoin: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue(rows),
      }),
    }),
  } as any);
}

/**
 * Mock helper: db.select().from().innerJoin().where().orderBy().limit().offset()
 * Used by: /:name/devices data query
 */
function mockSelectFromInnerJoinWhereOrderByLimitOffset(rows: any[]) {
  vi.mocked(db.select).mockReturnValueOnce({
    from: vi.fn().mockReturnValue({
      innerJoin: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          orderBy: vi.fn().mockReturnValue({
            limit: vi.fn().mockReturnValue({
              offset: vi.fn().mockResolvedValue(rows),
            }),
          }),
        }),
      }),
    }),
  } as any);
}


describe('software inventory routes', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    app = new Hono();
    app.route('/software-inventory', softwareInventoryRoutes);
  });

  // ============================================
  // POST /deny
  // ============================================
  describe('POST /software-inventory/deny', () => {
    it('creates new blocklist policy if none exists', async () => {
      // Existing blocklist policy lookup
      mockSelectFromWhereLimit([]);
      // Insert new policy
      vi.mocked(db.insert)
        .mockReturnValueOnce({
          values: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ id: POLICY_ID }]),
          }),
        } as any);
      // ensureDefaultConfigPolicyLink:
      mockSelectFromWhereLimit([]);
      vi.mocked(db.insert)
        .mockReturnValueOnce({
          values: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ id: 'config-1' }]),
          }),
        } as any)
        .mockReturnValueOnce({
          values: vi.fn().mockReturnValue({
            onConflictDoUpdate: vi.fn().mockResolvedValue(undefined),
          }),
        } as any)
        .mockReturnValueOnce({
          values: vi.fn().mockReturnValue({
            onConflictDoNothing: vi.fn().mockResolvedValue(undefined),
          }),
        } as any);

      const res = await app.request('/software-inventory/deny', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ softwareName: 'Malware.exe' }),
      });

      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.policyId).toBe(POLICY_ID);

      // Audit chain must record the denial
      expect(writeRouteAudit).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          orgId: ORG_ID,
          action: 'software_policy.inventory_deny',
          resourceType: 'software_policy',
          resourceId: POLICY_ID,
        }),
      );
      expect(recordSoftwarePolicyAudit).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'inventory_deny', policyId: POLICY_ID }),
      );
    });

    it('adds to existing blocklist', async () => {
      mockSelectFromWhereLimit([{
        id: POLICY_ID,
        rules: { software: [{ name: 'BadApp' }] },
      }]);
      const denySetSpy = vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue(undefined),
      });
      vi.mocked(db.update).mockReturnValueOnce({
        set: denySetSpy,
      } as any);
      // ensureDefaultConfigPolicyLink:
      mockSelectFromWhereLimit([{ id: 'config-1' }]);
      vi.mocked(db.insert)
        .mockReturnValueOnce({
          values: vi.fn().mockReturnValue({
            onConflictDoUpdate: vi.fn().mockResolvedValue(undefined),
          }),
        } as any)
        .mockReturnValueOnce({
          values: vi.fn().mockReturnValue({
            onConflictDoNothing: vi.fn().mockResolvedValue(undefined),
          }),
        } as any);

      const res = await app.request('/software-inventory/deny', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ softwareName: 'AnotherBadApp' }),
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);

      // Site-ceiling gate contract §3/finding 2.
      const denySetArg = (denySetSpy.mock.calls as any[])[0][0];
      expect(denySetArg.approvalGeneration).toBeDefined();
    });

    it('rejects missing softwareName', async () => {
      const res = await app.request('/software-inventory/deny', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({}),
      });

      expect(res.status).toBe(400);
    });
  });

  // ============================================
  // POST /clear
  // ============================================
  describe('POST /software-inventory/clear', () => {
    it('removes software from allowlist and blocklist', async () => {
      // db.select().from().where() — resolves directly to array
      mockSelectFromWhere([
        {
          id: 'policy-1',
          rules: { software: [{ name: 'TestApp', vendor: 'Vendor' }] },
        },
      ]);
      const clearSetSpy = vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue(undefined),
      });
      vi.mocked(db.update).mockReturnValueOnce({
        set: clearSetSpy,
      } as any);

      const res = await app.request('/software-inventory/clear', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ softwareName: 'TestApp', vendor: 'Vendor' }),
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.cleared).toBe(true);

      // Audit chain must record the clear on the affected policy
      expect(writeRouteAudit).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          orgId: ORG_ID,
          action: 'software_policy.inventory_clear',
          resourceType: 'software_policy',
          resourceId: 'policy-1',
        }),
      );
      expect(recordSoftwarePolicyAudit).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'inventory_clear', policyId: 'policy-1' }),
      );

      // Site-ceiling gate contract §3/finding 2.
      const clearSetArg = (clearSetSpy.mock.calls as any[])[0][0];
      expect(clearSetArg.approvalGeneration).toBeDefined();
    });

    it('returns cleared=false when software not found in any policy', async () => {
      mockSelectFromWhere([]);

      const res = await app.request('/software-inventory/clear', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ softwareName: 'UnknownApp' }),
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.cleared).toBe(false);
    });

    it('returns 400 when no org context', async () => {
      const { authMiddleware } = await import('../middleware/auth');
      vi.mocked(authMiddleware).mockImplementationOnce((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'user-1' },
          scope: 'partner',
          orgId: null,
          accessibleOrgIds: ['org-a', 'org-b'],
          canAccessOrg: () => true,
        });
        return next();
      });

      const res = await app.request('/software-inventory/clear', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ softwareName: 'TestApp' }),
      });

      expect(res.status).toBe(400);
    });
  });

  // ============================================
  // GET /:name/devices — Device drill-down
  // ============================================
  describe('GET /software-inventory/:name/devices', () => {
    it('returns devices with a specific software installed', async () => {
      // Count: db.select().from().innerJoin().where()
      mockSelectFromInnerJoinWhere([{ count: 2 }]);
      // Data: db.select().from().innerJoin().where().orderBy().limit().offset()
      mockSelectFromInnerJoinWhereOrderByLimitOffset([
        {
          deviceId: 'dev-1',
          hostname: 'workstation-01',
          osType: 'windows',
          osVersion: '11 Pro',
          version: '1.85.0',
          lastSeen: new Date(),
        },
        {
          deviceId: 'dev-2',
          hostname: 'workstation-02',
          osType: 'windows',
          osVersion: '10 Pro',
          version: '1.84.0',
          lastSeen: new Date(),
        },
      ]);

      const res = await app.request('/software-inventory/Visual%20Studio%20Code/devices', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(2);
      expect(body.data[0].hostname).toBe('workstation-01');
      expect(body.pagination.total).toBe(2);
    });

    it('returns empty when software not found', async () => {
      mockSelectFromInnerJoinWhere([{ count: 0 }]);
      mockSelectFromInnerJoinWhereOrderByLimitOffset([]);

      const res = await app.request('/software-inventory/NonexistentApp/devices', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(0);
    });

    // "All Orgs": a partner/multi-org caller with no orgId now drills down across
    // every accessible org (via auth.orgCondition) instead of 400ing — matching
    // the aggregate list. The old #620 "Organization context required" contract
    // no longer applies to this read endpoint.
    it('aggregates across accessible orgs when no orgId is provided (All Orgs)', async () => {
      const { authMiddleware } = await import('../middleware/auth');
      vi.mocked(authMiddleware).mockImplementationOnce((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'user-1' },
          scope: 'partner',
          orgId: null,
          accessibleOrgIds: ['org-a', 'org-b'],
          // Real partner orgCondition narrows to the accessible orgs (not undefined,
          // which would exercise the system-scope path instead).
          orgCondition: (col: any) => inArray(col, ['org-a', 'org-b']),
          canAccessOrg: () => true,
        });
        return next();
      });

      mockSelectFromInnerJoinWhere([{ count: 0 }]);
      mockSelectFromInnerJoinWhereOrderByLimitOffset([]);

      const res = await app.request('/software-inventory/TestApp/devices', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      expect((await res.json()).pagination.total).toBe(0);
    });
  });

  // ============================================
  // Multi-tenant isolation
  // ============================================
  describe('multi-tenant isolation', () => {
    const ORG_ID_OTHER = 'org-999';

    it('denies cross-org device drill-down', async () => {
      const { authMiddleware } = await import('../middleware/auth');
      vi.mocked(authMiddleware).mockImplementationOnce((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'user-2', email: 'other@example.com', name: 'Other User' },
          scope: 'organization',
          partnerId: null,
          orgId: ORG_ID_OTHER,
          accessibleOrgIds: [ORG_ID_OTHER],
          orgCondition: () => undefined,
          canAccessOrg: (id: string) => id === ORG_ID_OTHER,
        });
        return next();
      });

      // Count returns 0 because query is scoped to ORG_ID_OTHER
      mockSelectFromInnerJoinWhere([{ count: 0 }]);
      mockSelectFromInnerJoinWhereOrderByLimitOffset([]);

      const res = await app.request('/software-inventory/Visual%20Studio%20Code/devices', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      // User from ORG_ID_OTHER should not see devices from ORG_ID
      expect(body.data).toHaveLength(0);
      expect(body.pagination.total).toBe(0);
    });

    it('denies cross-org deny action', async () => {
      const { authMiddleware } = await import('../middleware/auth');
      vi.mocked(authMiddleware).mockImplementationOnce((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'user-2', email: 'other@example.com', name: 'Other User' },
          scope: 'partner',
          partnerId: 'partner-2',
          orgId: null,
          accessibleOrgIds: [ORG_ID_OTHER, 'org-another'],
          orgCondition: () => undefined,
          canAccessOrg: (id: string) => id === ORG_ID_OTHER,
        });
        return next();
      });

      // Partner with multiple orgs and no specific org context cannot deny software
      const res = await app.request('/software-inventory/deny', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ softwareName: 'Malware.exe' }),
      });

      expect(res.status).toBe(400);
    });

    it('denies cross-org clear action', async () => {
      const { authMiddleware } = await import('../middleware/auth');
      vi.mocked(authMiddleware).mockImplementationOnce((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'user-2', email: 'other@example.com', name: 'Other User' },
          scope: 'partner',
          partnerId: 'partner-2',
          orgId: null,
          accessibleOrgIds: [ORG_ID_OTHER, 'org-another'],
          orgCondition: () => undefined,
          canAccessOrg: (id: string) => id === ORG_ID_OTHER,
        });
        return next();
      });

      const res = await app.request('/software-inventory/clear', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ softwareName: 'TestApp' }),
      });

      expect(res.status).toBe(400);
    });
  });

});
