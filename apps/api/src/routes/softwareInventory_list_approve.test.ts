import { beforeEach, describe, expect, it, vi } from 'vitest';

// The holding-org refusal reads the org; the db mocks below do not model it.
vi.mock('../services/unassignedPool/protectedOrg', () => ({ isHoldingOrg: vi.fn(async () => false) }));
// #9635 placement guard: its resolver-backed reads are covered on real
// Postgres by softwarePolicyTie.integration.test.ts.
vi.mock('../services/softwarePolicyCoverage', () => ({ checkDefaultListPlacement: vi.fn(async () => ({ ok: true, overrides: [] })) }));
import { Hono } from 'hono';
import { inArray } from 'drizzle-orm';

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
    catalogId: 'softwareInventory.catalogId',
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

vi.mock('../services/softwarePolicyService', async (original) => ({
  ...await original<typeof import('../services/softwarePolicyService')>(),
  recordSoftwarePolicyAudit: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../services/featureConfigResolver', () => ({ resolveSoftwarePoliciesForDevices: vi.fn(async (ids: string[]) => new Map(ids.map((id) => [id, ['allow-1', 'block-1']]))), resolveSecurityAgentsLinksForDevices: vi.fn(async (ids: string[]) => new Map(ids.map((id) => [id, 'security-winner']))) }));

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
  // GET / — Aggregate inventory
  // ============================================
  describe('GET /software-inventory/', () => {
    it('returns aggregated software list with pagination', async () => {
      // getPolicyStatusMap: db.select().from().where() => []
      mockSelectFromWhere([]);
      // Count query: db.execute
      vi.mocked(db.execute).mockResolvedValueOnce([{ total: '2' }] as any);
      // Data query: db.execute
      vi.mocked(db.execute).mockResolvedValueOnce([
        {
          name: 'Visual Studio Code',
          vendor: 'Microsoft',
          device_count: '5',
          first_seen: '2026-01-01T00:00:00Z',
          last_seen: '2026-03-01T00:00:00Z',
          version_data: [
            { version: '1.85.0', device_id: 'dev-1' },
            { version: '1.85.0', device_id: 'dev-2' },
            { version: '1.84.0', device_id: 'dev-3' },
          ],
        },
        {
          name: 'Firefox',
          vendor: 'Mozilla',
          device_count: '3',
          first_seen: '2026-02-01T00:00:00Z',
          last_seen: '2026-03-10T00:00:00Z',
          version_data: [{ version: '122.0', device_id: 'dev-1' }],
        },
      ] as any);

      const res = await app.request('/software-inventory', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(2);
      expect(body.data[0].name).toBe('Visual Studio Code');
      expect(body.data[0].deviceCount).toBe(5);
      expect(body.data[0].versions).toBeDefined();
      expect(body.data[0].policyStatus).toBe('no_policy');
      expect(body.pagination.total).toBe(2);
    });

    // "All Orgs": a partner/multi-org caller with no orgId now aggregates across
    // every accessible org (via auth.orgCondition) instead of 400ing. This
    // supersedes the old #620 "Organization context required" contract for the
    // inventory READ endpoints; the policy writes still require a single org.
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

      mockSelectFromWhere([]); // getPolicyStatusMap
      vi.mocked(db.execute)
        .mockResolvedValueOnce([{ total: '0' }] as any)
        .mockResolvedValueOnce([] as any);

      const res = await app.request('/software-inventory', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      expect((await res.json()).pagination.total).toBe(0);
    });

    it('filters by search term', async () => {
      mockSelectFromWhere([]); // getPolicyStatusMap
      vi.mocked(db.execute)
        .mockResolvedValueOnce([{ total: '0' }] as any)
        .mockResolvedValueOnce([] as any);

      const res = await app.request('/software-inventory?search=chrome', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(0);
    });

    it('applies policy status from active policies', async () => {
      // getPolicyStatusMap - has an allowlist entry
      mockSelectFromWhere([{
        id: 'allow-1', mode: 'allowlist',
        rules: { software: [{ name: 'Visual Studio Code', vendor: 'Microsoft' }] },
        isActive: true,
      }]);
      vi.mocked(db.execute)
        .mockResolvedValueOnce([{ total: '1' }] as any)
        .mockResolvedValueOnce([{
          name: 'Visual Studio Code',
          vendor: 'Microsoft',
          device_count: '5',
          first_seen: '2026-01-01T00:00:00Z',
          last_seen: '2026-03-01T00:00:00Z',
          version_data: [{ version: '1.0', device_id: 'dev-1' }],
        }] as any);

      const res = await app.request('/software-inventory', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data[0].policyStatus).toBe('allowed');
    });
    it('keeps badges for the winning security-agent managed policy', async () => {
      mockSelectFromWhere([
        { id: 'managed-allow', mode: 'allowlist', managedByLinkId: 'security-winner', rules: { software: [{ name: 'Security Agent' }] } },
        { id: 'managed-loser', mode: 'blocklist', managedByLinkId: 'security-loser', rules: { software: [{ name: 'Security Agent' }] } },
      ]);
      vi.mocked(db.execute).mockResolvedValueOnce([{ total: '1' }] as any).mockResolvedValueOnce([{
        name: 'Security Agent', vendor: 'Vendor', device_count: '1', first_seen: null, last_seen: null,
        version_data: [{ version: '1.0', device_id: 'dev-1' }],
      }] as any);
      const response = await app.request('/software-inventory', { headers: { Authorization: 'Bearer token' } });
      expect(response.status).toBe(200);
      expect((await response.json()).data[0].policyStatus).toBe('allowed');
    });

    it('matches catalog IDs consistently with compliance without inflating version counts', async () => {
      mockSelectFromWhere([{
        id: 'block-1', mode: 'blocklist',
        rules: { software: [{ name: 'Visual Studio Code', catalogId: 'blocked-catalog' }] },
      }, {
        id: 'allow-1', mode: 'allowlist',
        rules: { software: [{ name: 'Visual Studio Code', catalogId: 'allowed-catalog' }] },
      }]);
      vi.mocked(db.execute)
        .mockResolvedValueOnce([{ total: '1' }] as any)
        .mockResolvedValueOnce([{
          name: 'Visual Studio Code', vendor: 'Microsoft', device_count: '2',
          first_seen: '2026-01-01T00:00:00Z', last_seen: '2026-03-01T00:00:00Z',
          version_data: [
            { version: '1.0', device_id: 'dev-1', catalog_id: 'allowed-catalog' },
            { version: '1.0', device_id: 'dev-1', catalog_id: 'other-catalog' },
            { version: '1.0', device_id: 'dev-2', catalog_id: 'allowed-catalog' },
          ],
        }] as any);
      const res = await app.request('/software-inventory', {
        headers: { Authorization: 'Bearer token' },
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data[0].policyStatus).toBe('allowed');
      expect(body.data[0].versions).toEqual([{ version: '1.0', count: 2 }]);
      expect(body.data[0].deviceCount).toBe(2);
    });

    it('gives an applying blocklist precedence over an allowlist irrespective of query order', async () => {
      // getPolicyStatusMap - has an allowlist entry
      mockSelectFromWhere([{ id: 'block-1', mode: 'blocklist', rules: { software: [{ name: 'Visual Studio*' }] } }, {
        id: 'allow-1', mode: 'allowlist',
        rules: { software: [{ name: 'Visual Studio Code', vendor: 'Microsoft' }] },
        isActive: true,
      }]);
      vi.mocked(db.execute)
        .mockResolvedValueOnce([{ total: '1' }] as any)
        .mockResolvedValueOnce([{
          name: 'Visual Studio Code',
          vendor: 'Microsoft',
          device_count: '5',
          first_seen: '2026-01-01T00:00:00Z',
          last_seen: '2026-03-01T00:00:00Z',
          version_data: [{ version: '1.0', device_id: 'dev-1' }],
        }] as any);

      const res = await app.request('/software-inventory', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data[0].policyStatus).toBe('blocked');
    });
    it('ignores a blocklist that does not reach any device in the inventory row', async () => {
      // getPolicyStatusMap - has an allowlist entry
      mockSelectFromWhere([{ id: 'not-assigned', mode: 'blocklist', rules: { software: [{ name: 'Visual Studio*' }] } }, {
        id: 'allow-1', mode: 'allowlist',
        rules: { software: [{ name: 'Visual Studio Code', vendor: 'Microsoft' }] },
        isActive: true,
      }]);
      vi.mocked(db.execute)
        .mockResolvedValueOnce([{ total: '1' }] as any)
        .mockResolvedValueOnce([{
          name: 'Visual Studio Code',
          vendor: 'Microsoft',
          device_count: '5',
          first_seen: '2026-01-01T00:00:00Z',
          last_seen: '2026-03-01T00:00:00Z',
          version_data: [{ version: '1.0', device_id: 'dev-1' }],
        }] as any);

      const res = await app.request('/software-inventory', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data[0].policyStatus).toBe('allowed');
    });
  });

  // ============================================
  // POST /approve
  // ============================================
  describe('POST /software-inventory/approve', () => {
    it('creates new allowlist policy if none exists', async () => {
      // Existing allowlist policy lookup: db.select().from().where().limit(1)
      mockSelectFromWhereLimit([]);
      // Insert new policy
      vi.mocked(db.insert)
        .mockReturnValueOnce({
          values: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ id: POLICY_ID }]),
          }),
        } as any);
      // ensureDefaultConfigPolicyLink:
      // Config policy select: db.select().from().where().limit(1)
      mockSelectFromWhereLimit([]);
      // Insert config policy
      vi.mocked(db.insert)
        .mockReturnValueOnce({
          values: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ id: 'config-1' }]),
          }),
        } as any)
        // Feature link upsert
        .mockReturnValueOnce({
          values: vi.fn().mockReturnValue({
            onConflictDoNothing: vi.fn().mockResolvedValue(undefined),
          }),
        } as any)
        // Assignment upsert
        .mockReturnValueOnce({
          values: vi.fn().mockReturnValue({
            onConflictDoNothing: vi.fn().mockResolvedValue(undefined),
          }),
        } as any);

      const res = await app.request('/software-inventory/approve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ softwareName: 'Visual Studio Code', vendor: 'Microsoft' }),
      });

      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.policyId).toBe(POLICY_ID);

      // Audit chain must record the approval
      expect(writeRouteAudit).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          orgId: ORG_ID,
          action: 'software_policy.inventory_approve',
          resourceType: 'software_policy',
          resourceId: POLICY_ID,
        }),
      );
      expect(recordSoftwarePolicyAudit).toHaveBeenCalledWith(
        expect.objectContaining({
          orgId: ORG_ID,
          policyId: POLICY_ID,
          action: 'inventory_approve',
        }),
      );
    });

    it('adds to existing allowlist if one exists', async () => {
      // Existing allowlist policy lookup
      mockSelectFromWhereLimit([{
        id: POLICY_ID,
        rules: { software: [{ name: 'Firefox', vendor: 'Mozilla' }], allowUnknown: false },
      }]);
      // Update policy rules
      const approveSetSpy = vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue(undefined),
      });
      vi.mocked(db.update).mockReturnValueOnce({
        set: approveSetSpy,
      } as any);
      // ensureDefaultConfigPolicyLink:
      // Config policy select
      mockSelectFromWhereLimit([{ id: 'config-1' }]);
      // Feature link upsert
      vi.mocked(db.insert)
        .mockReturnValueOnce({
          values: vi.fn().mockReturnValue({
            onConflictDoNothing: vi.fn().mockResolvedValue(undefined),
          }),
        } as any)
        // Assignment upsert
        .mockReturnValueOnce({
          values: vi.fn().mockReturnValue({
            onConflictDoNothing: vi.fn().mockResolvedValue(undefined),
          }),
        } as any);

      const res = await app.request('/software-inventory/approve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ softwareName: 'Chrome', vendor: 'Google' }),
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.policyId).toBe(POLICY_ID);

      // Audit chain must record the approval on the existing policy
      expect(writeRouteAudit).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: 'software_policy.inventory_approve',
          resourceType: 'software_policy',
          resourceId: POLICY_ID,
        }),
      );
      expect(recordSoftwarePolicyAudit).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'inventory_approve', policyId: POLICY_ID }),
      );

      // Site-ceiling gate contract §3/finding 2: adding to the allowlist is a
      // governing edit a queued compliance job needs to detect.
      const approveSetArg = (approveSetSpy.mock.calls as any[])[0][0];
      expect(approveSetArg.approvalGeneration).toBeDefined();
    });

    it('returns 400 when org context missing', async () => {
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

      const res = await app.request('/software-inventory/approve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ softwareName: 'Test' }),
      });

      expect(res.status).toBe(400);
    });

    it('rejects missing softwareName', async () => {
      const res = await app.request('/software-inventory/approve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({}),
      });

      expect(res.status).toBe(400);
    });
  });

  // ============================================
  // Multi-tenant isolation
  // ============================================
  describe('multi-tenant isolation', () => {
    const ORG_ID_OTHER = 'org-999';

    it('denies cross-org software inventory listing', async () => {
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

      // getPolicyStatusMap returns empty for different org
      mockSelectFromWhere([]);
      // Count returns 0 because filtered by ORG_ID_OTHER (not ORG_ID)
      vi.mocked(db.execute)
        .mockResolvedValueOnce([{ total: '0' }] as any)
        .mockResolvedValueOnce([] as any);

      const res = await app.request('/software-inventory', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      // User from ORG_ID_OTHER should not see software from ORG_ID
      expect(body.data).toHaveLength(0);
    });

    it('denies cross-org software approval', async () => {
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

      // Partner user with multiple orgs and no specific org context cannot approve
      const res = await app.request('/software-inventory/approve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ softwareName: 'Malware.exe' }),
      });

      expect(res.status).toBe(400);
    });
  });

});
