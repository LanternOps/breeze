import { beforeEach, describe, expect, it, vi } from 'vitest';

// The holding-org refusal reads the org; the db mocks below do not model it.
// The read before the lock, and the running servers: softwareSideBySide.integration.test.ts.
vi.mock('../services/softwareInventoryDefaultLists', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/softwareInventoryDefaultLists')>()),
  previewDefaultListChange: vi.fn(async () => ({ fills: false, onAllowlist: false })),
}));
vi.mock('../services/softwareListAnswersReady', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/softwareListAnswersReady')>()),
  listAnswersNotReady: vi.fn(async () => null), listAnswersNotReadyUnderLock: vi.fn(async () => null),
}));
vi.mock('../services/unassignedPool/protectedOrg', () => ({ managedOrgRefusal: vi.fn(async () => null) }));
// #9635 placement guard: its resolver-backed reads are covered on real
// Postgres by softwarePolicyTie.integration.test.ts.
vi.mock('../services/softwarePolicyCoverage', () => ({ checkDefaultListPlacement: vi.fn(async () => ({ ok: true, overrides: [] })) }));
// The reads behind the extra fields of an Approve: softwareApproveHarmless.integration.test.ts.
vi.mock('../services/softwareApproveFacts', () => ({ readApproveFacts: vi.fn(async () => ({})), readReachBeforeApprove: vi.fn(async () => ({ activeListIds: [], reach: undefined })) }));
import { Hono } from 'hono';

const { authRef } = vi.hoisted(() => ({ authRef: { current: {} as any } }));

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
    runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
    withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
    withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
    db,
  };
});

vi.mock('../db/schema', () => ({
  devices: { id: 'devices.id', orgId: 'devices.orgId' },
  softwareInventory: {
    deviceId: 'softwareInventory.deviceId', name: 'softwareInventory.name',
    vendor: 'softwareInventory.vendor', version: 'softwareInventory.version', lastSeen: 'softwareInventory.lastSeen',
  },
  softwarePolicies: {
    id: 'softwarePolicies.id', orgId: 'softwarePolicies.orgId', name: 'softwarePolicies.name',
    mode: 'softwarePolicies.mode', isActive: 'softwarePolicies.isActive', rules: 'softwarePolicies.rules',
    partnerId: 'softwarePolicies.partnerId', createdAt: 'softwarePolicies.createdAt', managedByLinkId: 'softwarePolicies.managedByLinkId',
  },
  organizations: { id: 'organizations.id', partnerId: 'organizations.partnerId' },
  configurationPolicies: {
    id: 'configurationPolicies.id', orgId: 'configurationPolicies.orgId',
    name: 'configurationPolicies.name', status: 'configurationPolicies.status',
  },
  configPolicyFeatureLinks: {
    configPolicyId: 'configPolicyFeatureLinks.configPolicyId', featureType: 'configPolicyFeatureLinks.featureType',
    featurePolicyId: 'configPolicyFeatureLinks.featurePolicyId', updatedAt: 'configPolicyFeatureLinks.updatedAt',
  },
  configPolicyAssignments: {
    configPolicyId: 'configPolicyAssignments.configPolicyId', level: 'configPolicyAssignments.level',
    targetId: 'configPolicyAssignments.targetId', priority: 'configPolicyAssignments.priority',
    assignedBy: 'configPolicyAssignments.assignedBy',
  },
}));

vi.mock('../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', authRef.current);
    return next();
  }),
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermission: vi.fn(() => async (_c: any, next: any) => next()),
  requireMfa: vi.fn(() => async (_c: any, next: any) => next()),
}));

vi.mock('../services/auditEvents', () => ({ writeRouteAudit: vi.fn() }));
vi.mock('../services/softwarePolicyUninstallCancel', () => ({ cancelAutomaticUninstallsOfPolicies: vi.fn(async (_scope: unknown, cancels: readonly unknown[]) => cancels.map(() => 0)) }));
vi.mock('../services/softwarePolicyService', () => ({ recordSoftwarePolicyAudit: vi.fn().mockResolvedValue(undefined) }));

import { softwareInventoryRoutes } from './softwareInventory';
import { db } from '../db';

const ORG_ID = 'org-111';

function orgAuth(allowedSiteIds: string[] | undefined) {
  return {
    user: { id: 'user-1', email: 'test@example.com', name: 'Test User' },
    scope: 'organization',
    partnerId: null,
    orgId: ORG_ID,
    accessibleOrgIds: [ORG_ID],
    allowedSiteIds,
    orgCondition: () => undefined,
    canAccessOrg: (id: string) => id === ORG_ID,
  };
}

function app() {
  const instance = new Hono();
  instance.route('/software-inventory', softwareInventoryRoutes);
  return instance;
}

describe('software inventory approve/deny/clear site-ceiling gate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    ['/approve', ['s1']],
    ['/approve', []],
    ['/deny', ['s1']],
    ['/clear', ['s1']],
  ] as const)('restricted caller on POST %s (%j) denied 403, no db access', async (route, allowedSiteIds) => {
    authRef.current = orgAuth([...allowedSiteIds]);
    const res = await app().request(`/software-inventory${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ softwareName: 'Acme Tool', vendor: 'Acme' }),
    });
    expect(res.status).toBe(403);
    expect(db.select).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
  });

  it('unrestricted caller (allowedSiteIds undefined) is unaffected: POST /approve proceeds', async () => {
    authRef.current = orgAuth(undefined);
    (db.select as any).mockReturnValue({
      from: () => ({
        where: () => Object.assign(Promise.resolve([]), {
          limit: () => Object.assign(Promise.resolve([]), { for: () => Promise.resolve([]) }),
          // The default-list write locks both default rows in one ordered read.
          orderBy: () => ({ for: () => Promise.resolve([
            { id: 'policy-1', name: 'Default Allowlist', mode: 'allowlist', isActive: true, rules: { software: [] } },
          ]) }),
        }),
      }),
    });
    (db.update as any).mockReturnValue({ set: () => ({ where: () => Promise.resolve() }) });
    const res = await app().request('/software-inventory/approve', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ softwareName: 'Acme Tool', vendor: 'Acme' }),
    });
    expect(res.status).toBe(200);
    expect(db.update).toHaveBeenCalled();
  });
});
