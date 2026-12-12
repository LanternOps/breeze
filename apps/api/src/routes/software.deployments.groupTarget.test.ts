import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import { softwareRoutes } from './software';
import { db } from '../db';
import { resolveExecutionSafeGroupIds } from '../services/executionTargetGating';
import { createSoftwareDeployment } from '../services/softwareDeployment';
import { createSoftwareDeploymentFromRequest, resolveSoftwareTargetDeviceIds } from '../services/softwareDeploymentOps';

const ORG_ID = 'a0000000-0000-4000-8000-0000000000a0';
const GROUP_A = 'a0000000-0000-4000-8000-000000000001';
const GROUP_B = 'a0000000-0000-4000-8000-000000000002';
const DEVICE_ID = 'a0000000-0000-4000-8000-000000000003';
const VERSION_ID = 'a0000000-0000-4000-8000-000000000004';
const CATALOG_ID = 'a0000000-0000-4000-8000-000000000005';

vi.mock('../services', () => ({}));

vi.mock('../services/deviceGroupOwnership', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/deviceGroupOwnership')>()),
  findPartnerOwnedGroupIds: vi.fn(async () => [] as string[]),
}));

vi.mock('../services/executionTargetGating', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/executionTargetGating')>()),
  resolveExecutionSafeGroupIds: vi.fn(async (groupIds: string[]) => ({
    allowedGroupIds: [...groupIds],
    refusedGroups: [],
  })),
}));

vi.mock('../services/softwareDeployment', () => ({
  createSoftwareDeployment: vi.fn(),
  buildAndDispatchSoftwareInstalls: vi.fn(),
}));

vi.mock('../services/softwareDeploymentOps', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/softwareDeploymentOps')>()),
  createSoftwareDeploymentFromRequest: vi.fn(),
  resolveSoftwareTargetDeviceIds: vi.fn(),
}));

vi.mock('../services/deploymentTargetResolver', () => ({
  resolveDeploymentTargets: vi.fn().mockResolvedValue([]),
}));

vi.mock('../services/auditEvents', () => ({ writeRouteAudit: vi.fn() }));
vi.mock('../services/sentry', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock('./agentWs', () => ({ sendCommandToAgent: vi.fn(() => true) }));

vi.mock('../db', () => ({
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: {
    execute: vi.fn(),
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn({})),
  },
}));

vi.mock('../db/schema', () => ({
  maintenanceWindows: { id: 'mw.id', orgId: 'mw.org_id' },
  softwareCatalog: { id: 'id', orgId: 'org_id', partnerId: 'partner_id', integrationProvider: 'integration_provider', name: 'name' },
  softwareVersions: { id: 'id', catalogId: 'catalog_id', isLatest: 'is_latest', version: 'version' },
  softwareDeployments: { id: 'id', orgId: 'org_id' },
  deploymentResults: { id: 'dr_id', deploymentId: 'deployment_id' },
  softwareInventory: { deviceId: 'device_id', name: 'name' },
  devices: { id: 'id', orgId: 'org_id', siteId: 'site_id' },
  softwareInstallMethods: { id: 'sim_id', catalogId: 'sim_catalog_id' },
  deviceCommands: { id: 'dc_id' },
  organizations: { id: 'id', name: 'name' },
  sites: { id: 'id', orgId: 'org_id', name: 'name' },
}));

vi.mock('../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', {
      user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
      userId: 'user-123',
      scope: 'organization',
      orgId: 'a0000000-0000-4000-8000-0000000000a0',
      partnerId: null,
      accessibleOrgIds: ['a0000000-0000-4000-8000-0000000000a0'],
      canAccessOrg: () => true,
    });
    return next();
  }),
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermission: vi.fn(() => async (_c: any, next: any) => next()),
  requireMfa: vi.fn(() => async (_c: any, next: any) => next()),
  withAuthDbAccessContext: vi.fn(async (_auth: any, fn: () => Promise<unknown>) => fn()),
  requireSiteAccess: vi.fn(() => async (_c: any, next: any) => next()),
}));

const selectResult = (rows: unknown): any => {
  const p: any = new Proxy(() => p, {
    get: (_t, prop) => (prop === 'then' ? (resolve: any) => resolve(rows) : () => p),
  });
  return p;
};

const post = (app: Hono, path: string, body: unknown) =>
  app.request(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
    body: JSON.stringify(body),
  });

const groupsBody = (targetType: string, targetIds: string[]) => ({
  name: 'Deploy',
  softwareVersionId: VERSION_ID,
  deploymentType: 'install',
  scheduleType: 'immediate',
  targetType,
  targetIds,
});

const broken = (id: string) => ({ id, refusedFields: [], reason: 'cycle' as const, causeGroupId: id });
const fieldsRefused = (id: string) => ({ id, refusedFields: ['hostname'], reason: 'refused_fields' as const, causeGroupId: id });

describe('software deployment create routes: group target save rule', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(createSoftwareDeploymentFromRequest).mockResolvedValue({ status: 201, body: { data: { id: 'dep-1' } } } as never);
    vi.mocked(resolveSoftwareTargetDeviceIds).mockResolvedValue({ deviceIds: [DEVICE_ID] } as never);
    app = new Hono();
    app.route('/software', softwareRoutes);
  });

  it('POST /software/deployments answers 400 GROUP_TARGET_BROKEN for a group with a broken definition and creates nothing', async () => {
    vi.mocked(resolveExecutionSafeGroupIds).mockResolvedValueOnce({
      allowedGroupIds: [GROUP_B],
      refusedGroups: [broken(GROUP_A)],
    } as never);

    const res = await post(app, '/software/deployments', groupsBody('groups', [GROUP_A, GROUP_B]));

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body).toMatchObject({
      code: 'GROUP_TARGET_BROKEN',
      groupIds: [GROUP_A],
      groups: [{ groupId: GROUP_A, reason: 'cycle', causeGroupId: GROUP_A }],
    });
    expect(typeof body.error).toBe('string');
    expect(resolveExecutionSafeGroupIds).toHaveBeenCalledWith([GROUP_A, GROUP_B], { members: { scope: 'group' }, orgId: ORG_ID });
    expect(createSoftwareDeploymentFromRequest).not.toHaveBeenCalled();
  });

  it('POST /software/deployments saves a group refused only for device-reported fields and the response carries the warning', async () => {
    vi.mocked(resolveExecutionSafeGroupIds).mockResolvedValueOnce({
      allowedGroupIds: [],
      refusedGroups: [fieldsRefused(GROUP_A)],
    } as never);

    const res = await post(app, '/software/deployments', groupsBody('groups', [GROUP_A]));

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.data).toEqual({ id: 'dep-1' });
    expect(body.warnings).toHaveLength(1);
    expect(body.warnings[0]).toContain(GROUP_A);
    expect(body.warnings[0]).toContain('hostname');
    expect(resolveExecutionSafeGroupIds).toHaveBeenCalledWith([GROUP_A], { members: { scope: 'group' }, orgId: ORG_ID });
    expect(createSoftwareDeploymentFromRequest).toHaveBeenCalledTimes(1);
  });

  it('POST /software/deployments carries no warnings when every group is allowed', async () => {
    const res = await post(app, '/software/deployments', groupsBody('groups', [GROUP_A]));

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body).not.toHaveProperty('warnings');
    expect(resolveExecutionSafeGroupIds).toHaveBeenCalledWith([GROUP_A], { members: { scope: 'group' }, orgId: ORG_ID });
  });

  it('POST /software/deployments judges nothing for a devices target', async () => {
    const res = await post(app, '/software/deployments', groupsBody('devices', [DEVICE_ID]));

    expect(res.status).toBe(201);
    expect(resolveExecutionSafeGroupIds).not.toHaveBeenCalled();
  });

  describe('legacy POST /software/deploy', () => {
    const legacyBody = { softwareId: CATALOG_ID, version: '1.0.0', targets: { deviceGroupIds: [GROUP_A] } };

    beforeEach(() => {
      vi.mocked(db.select)
        .mockReturnValueOnce(selectResult([{ id: CATALOG_ID, orgId: ORG_ID, name: 'TestApp', integrationProvider: null }]))
        .mockReturnValueOnce(selectResult([{ id: VERSION_ID, catalogId: CATALOG_ID, version: '1.0.0' }]));
      vi.mocked(createSoftwareDeployment).mockResolvedValue({
        deploymentId: 'dep-legacy', deployment: { id: 'dep-legacy' }, status: 'pending', dispatchedDeviceIds: [DEVICE_ID],
      } as never);
    });

    it('POST /software/deploy answers 400 GROUP_TARGET_BROKEN for a broken deviceGroupIds entry and creates nothing', async () => {
      vi.mocked(resolveExecutionSafeGroupIds).mockResolvedValueOnce({
        allowedGroupIds: [],
        refusedGroups: [broken(GROUP_A)],
      } as never);

      const res = await post(app, '/software/deploy', legacyBody);

      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({
        code: 'GROUP_TARGET_BROKEN',
        groupIds: [GROUP_A],
        groups: [{ groupId: GROUP_A, reason: 'cycle', causeGroupId: GROUP_A }],
      });
      expect(resolveExecutionSafeGroupIds).toHaveBeenCalledWith([GROUP_A], { members: { scope: 'group' }, orgId: ORG_ID });
      expect(createSoftwareDeployment).not.toHaveBeenCalled();
    });

    it('POST /software/deploy saves with the warning for a group refused only for device-reported fields', async () => {
      vi.mocked(resolveExecutionSafeGroupIds).mockResolvedValueOnce({
        allowedGroupIds: [],
        refusedGroups: [fieldsRefused(GROUP_A)],
      } as never);

      const res = await post(app, '/software/deploy', legacyBody);

      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.id).toBe('dep-legacy');
      expect(body.warnings).toHaveLength(1);
      expect(body.warnings[0]).toContain(GROUP_A);
      expect(body.warnings[0]).toContain('hostname');
      expect(resolveExecutionSafeGroupIds).toHaveBeenCalledWith([GROUP_A], { members: { scope: 'group' }, orgId: ORG_ID });
      expect(createSoftwareDeployment).toHaveBeenCalledTimes(1);
    });
  });
});
