import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';

/**
 * #13202: an assignment is how a patch link with BitLocker suspension on
 * REACHES devices, so adding one (single POST and the staged Apply) needs
 * devices.execute + MFA, like assigning a policy that arms vendor updates.
 * Removing an assignment is never gated for a person.
 */
const {
  getConfigPolicyMock,
  assignPolicyMock,
  unassignPolicyMock,
  getAssignmentsMock,
  listAssignmentsMock,
  validateAssignmentTargetMock,
  authorizeAssignmentTargetMock,
  authorizeAssignmentTargetsMock,
  mfaState,
  permState,
} = vi.hoisted(() => ({
  getConfigPolicyMock: vi.fn(),
  assignPolicyMock: vi.fn(),
  unassignPolicyMock: vi.fn(),
  getAssignmentsMock: vi.fn(),
  listAssignmentsMock: vi.fn(),
  validateAssignmentTargetMock: vi.fn(),
  authorizeAssignmentTargetMock: vi.fn(),
  authorizeAssignmentTargetsMock: vi.fn(),
  mfaState: { satisfied: true },
  permState: { permissions: { permissions: [{ resource: '*', action: '*' }] } as any },
}));
const POLICY_ID_FOR_MOCK = '22222222-2222-2222-2222-222222222222';
const SITE_FOR_MOCK = '33333333-3333-3333-3333-333333333331';

vi.mock('../../services/configurationPolicy', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../services/configurationPolicy')>();
  return {
    ...original,
    getConfigPolicy: getConfigPolicyMock,
    assignPolicy: assignPolicyMock,
    unassignPolicy: unassignPolicyMock,
    getAssignments: getAssignmentsMock,
    listAssignments: listAssignmentsMock,
    listAssignmentsForTarget: vi.fn(),
    validateAssignmentTarget: validateAssignmentTargetMock,
    authorizeAssignmentTarget: authorizeAssignmentTargetMock,
    authorizeAssignmentTargets: authorizeAssignmentTargetsMock,
    getAssignment: vi.fn(async (aid: string) => ({ id: aid, configPolicyId: POLICY_ID_FOR_MOCK, level: 'site', targetId: SITE_FOR_MOCK })),
  };
});
vi.mock('../../services/configPolicyReach', () => ({ computeAssignmentDelta: vi.fn(async () => ({ added: 1, removed: 0 })) }));
vi.mock('../../services/auditEvents', () => ({ writeRouteAudit: vi.fn() }));
vi.mock('../../services/remoteAccessPolicy', () => ({ invalidateRemoteAccessCache: vi.fn() }));
vi.mock('../../services/configPolicyGroupGating', () => ({ selfReportedGroupAssignmentWarnings: vi.fn(async () => []) }));
vi.mock('../../db', () => ({ withDbTransaction: vi.fn(async (fn: () => Promise<unknown>) => fn()) }));
vi.mock('../../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => next()),
  requireScope: vi.fn(() => (c: any, next: any) => next()),
  requirePermission: vi.fn(() => (c: any, next: any) => next()),
  // Pass-through: the no-MFA cases prove the gate's own MFA check.
  requireMfa: vi.fn(() => async (_c: any, next: any) => next()),
  hasSatisfiedMfa: vi.fn(() => mfaState.satisfied),
}));
vi.mock('../../services/configPolicyExecutableRules', () => ({
  softwarePolicyExecutableRulesInForce: vi.fn(async () => false),
}));
vi.mock('../../services/configPolicyAutomaticUninstall', () => ({
  softwarePolicyUninstallsInForce: vi.fn(async () => false),
  parentPolicyBringsAutomaticUninstall: vi.fn(async () => false),
  defaultListLinkBringsAutomaticUninstall: vi.fn(async () => false),
}));

import { assignmentRoutes } from './assignments';

const ORG_ID = '11111111-1111-1111-1111-111111111111';
const POLICY_ID = '22222222-2222-2222-2222-222222222222';
const SITE_A = '33333333-3333-3333-3333-333333333331';
const DEVICE_ID = '44444444-4444-4444-4444-444444444444';
const ROW_1 = '55555555-5555-5555-5555-555555555551';

const patchLink = (rebootSuspendBitLocker: boolean) => ({
  id: 'patch-link', featureType: 'patch', inlineSettings: { rebootPolicy: 'always', rebootSuspendBitLocker },
});
const WRITE_ONLY = { permissions: [{ resource: 'devices', action: 'write' }] } as any;
const EXECUTE = { permissions: [{ resource: 'devices', action: 'execute' }] } as any;

function buildApp() {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('auth', {
      scope: 'organization',
      orgId: ORG_ID,
      partnerId: null,
      user: { id: 'user-1' },
      token: { scope: 'organization' },
      accessibleOrgIds: [ORG_ID],
      canAccessOrg: (o: string) => o === ORG_ID,
    } as any);
    c.set('permissions', permState.permissions);
    await next();
  });
  app.route('/', assignmentRoutes);
  return app;
}

const request = (path: string, method: string, body?: unknown) => buildApp().request(`/${POLICY_ID}${path}`, {
  method,
  headers: { 'Content-Type': 'application/json' },
  ...(body ? { body: JSON.stringify(body) } : {}),
});
const assign = () => request('/assignments', 'POST', { level: 'device', targetId: DEVICE_ID });
const apply = (body: unknown) => request('/assignments/apply', 'POST', body);

const policy = (over: Record<string, unknown>) => ({
  id: POLICY_ID, orgId: ORG_ID, partnerId: null, name: 'P', parentPolicyId: null, parentPolicy: null, featureLinks: [], ...over,
});
const storedRow = (id: string) => ({ id, configPolicyId: POLICY_ID, level: 'site', targetId: SITE_A, priority: 0, roleFilter: null, osFilter: null });

describe('assignment doors — BitLocker suspension before restarts (#13202)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mfaState.satisfied = true;
    permState.permissions = WRITE_ONLY;
    validateAssignmentTargetMock.mockResolvedValue({ valid: true });
    authorizeAssignmentTargetMock.mockResolvedValue({ valid: true });
    authorizeAssignmentTargetsMock.mockImplementation(async (_auth: unknown, targets: Array<{ level: string; targetId: string }>) =>
      new Map(targets.map((t) => [`${t.level}:${t.targetId}`, true])));
    assignPolicyMock.mockImplementation(async (_p: string, level: string, targetId: string) => ({ id: `new-${targetId}`, configPolicyId: POLICY_ID, level, targetId }));
    unassignPolicyMock.mockResolvedValue(storedRow(ROW_1));
    getAssignmentsMock.mockResolvedValue([storedRow(ROW_1)]);
    listAssignmentsMock.mockResolvedValue([storedRow(ROW_1)]);
  });

  it('assigning a policy whose patch link has it on needs devices.execute', async () => {
    getConfigPolicyMock.mockResolvedValue(policy({ featureLinks: [patchLink(true)] }));
    const res = await assign();
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'patch_bitlocker_execute_required' });
    expect(assignPolicyMock).not.toHaveBeenCalled();
  });

  it('with devices.execute but no MFA it is refused; with both it passes', async () => {
    permState.permissions = EXECUTE;
    getConfigPolicyMock.mockResolvedValue(policy({ featureLinks: [patchLink(true)] }));
    mfaState.satisfied = false;
    const refused = await assign();
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: 'MFA_REQUIRED' });
    expect(assignPolicyMock).not.toHaveBeenCalled();
    mfaState.satisfied = true;
    expect((await assign()).status).toBe(201);
  });

  it('an "on" inherited from the parent is gated; an own override with it off is not', async () => {
    getConfigPolicyMock.mockResolvedValue(policy({ parentPolicyId: 'parent', parentPolicy: { id: 'parent', featureLinks: [patchLink(true)] } }));
    expect((await assign()).status).toBe(403);
    getConfigPolicyMock.mockResolvedValue(policy({
      parentPolicyId: 'parent', featureLinks: [patchLink(false)], parentPolicy: { id: 'parent', featureLinks: [patchLink(true)] },
    }));
    expect((await assign()).status).toBe(201);
  });

  it('an unresolvable parent fails closed', async () => {
    getConfigPolicyMock.mockResolvedValue(policy({ parentPolicyId: 'parent', parentPolicy: null }));
    const res = await assign();
    expect(res.status).toBe(403);
    expect(assignPolicyMock).not.toHaveBeenCalled();
  });

  it('a patch link with it off is assigned with devices.write', async () => {
    getConfigPolicyMock.mockResolvedValue(policy({ featureLinks: [patchLink(false)] }));
    expect((await assign()).status).toBe(201);
  });

  it('the staged Apply gates an add the same way, and lets a person remove one', async () => {
    getConfigPolicyMock.mockResolvedValue(policy({ featureLinks: [patchLink(true)] }));
    const refused = await apply({ add: [{ level: 'site', targetId: SITE_A }] });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: 'patch_bitlocker_execute_required' });
    expect(assignPolicyMock).not.toHaveBeenCalled();

    const removed = await apply({ remove: [ROW_1] });
    expect(removed.status).toBe(201);
    expect(unassignPolicyMock).toHaveBeenCalled();
  });

  it('a person removing a single assignment is never gated', async () => {
    getConfigPolicyMock.mockResolvedValue(policy({ featureLinks: [patchLink(true)] }));
    const res = await request(`/assignments/${ROW_1}`, 'DELETE');
    expect(res.status).toBe(200);
    expect(unassignPolicyMock).toHaveBeenCalled();
  });
});
