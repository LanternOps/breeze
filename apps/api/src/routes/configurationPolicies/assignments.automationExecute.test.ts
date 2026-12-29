import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';

const {
  getConfigPolicyMock,
  assignPolicyMock,
  validateAssignmentTargetMock,
  authorizeAssignmentTargetMock,
  mfaState,
  permState,
} = vi.hoisted(() => ({
  getConfigPolicyMock: vi.fn(),
  assignPolicyMock: vi.fn(),
  validateAssignmentTargetMock: vi.fn(),
  authorizeAssignmentTargetMock: vi.fn(),
  mfaState: { satisfied: true },
  permState: { permissions: { permissions: [{ resource: '*', action: '*' }] } as any },
}));

vi.mock('../../services/configurationPolicy', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../services/configurationPolicy')>();
  return {
    ...original,
    getConfigPolicy: getConfigPolicyMock,
    assignPolicy: assignPolicyMock,
    unassignPolicy: vi.fn(),
    listAssignments: vi.fn(),
    listAssignmentsForTarget: vi.fn(),
    validateAssignmentTarget: validateAssignmentTargetMock,
    authorizeAssignmentTarget: authorizeAssignmentTargetMock,
    getAssignment: vi.fn(),
  };
});
vi.mock('../../services/auditEvents', () => ({ writeRouteAudit: vi.fn() }));
vi.mock('../../services/remoteAccessPolicy', () => ({ invalidateRemoteAccessCache: vi.fn() }));
vi.mock('../../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => next()),
  requireScope: vi.fn(() => (c: any, next: any) => next()),
  requirePermission: vi.fn(() => (c: any, next: any) => next()),
  // Route-level MFA stand-in, same shape as assignments.test.ts.
  // Pass-through: the route-level MFA gate is covered elsewhere. A pass-through
  // here makes the no-MFA cases prove the automation gate's own MFA check.
  requireMfa: vi.fn(() => async (_c: any, next: any) => next()),
  hasSatisfiedMfa: vi.fn(() => mfaState.satisfied),
}));

import { assignmentRoutes } from './assignments';

const ORG_ID = '11111111-1111-1111-1111-111111111111';
const POLICY_ID = '22222222-2222-2222-2222-222222222222';
const DEVICE_ID = '44444444-4444-4444-4444-444444444444';

const command = { type: 'execute_command', command: 'whoami', shell: 'powershell' };
const notify = { type: 'send_notification', notificationChannelId: 'chan-1' };
const automation = (actions: unknown[], over: Record<string, unknown> = {}) => ({
  id: 'auto-link',
  featureType: 'automation',
  inlineSettings: { items: [{ name: 'A', enabled: true, triggerType: 'schedule', cronExpression: '0 2 * * *', actions, ...over }] },
});
const RUNS = automation([command]);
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

function assign() {
  return buildApp().request(`/${POLICY_ID}/assignments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ level: 'device', targetId: DEVICE_ID }),
  });
}

const policy = (over: Record<string, unknown>) => ({
  id: POLICY_ID, orgId: ORG_ID, partnerId: null, name: 'P', parentPolicyId: null, parentPolicy: null, featureLinks: [], ...over,
});

// Strix finding (round 2) on #13626: an assignment is how a policy's stored
// device-acting automation reaches devices, so adding one needs the same grant
// as saving that automation: devices:execute plus MFA.
describe('POST /:id/assignments — device-acting automation gate (#13622)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mfaState.satisfied = true;
    permState.permissions = WRITE_ONLY;
    validateAssignmentTargetMock.mockResolvedValue({ valid: true });
    authorizeAssignmentTargetMock.mockResolvedValue({ valid: true });
    assignPolicyMock.mockResolvedValue({ id: 'assignment-1' });
  });

  it('assigning a policy whose own automation runs a command needs execute', async () => {
    getConfigPolicyMock.mockResolvedValue(policy({ featureLinks: [RUNS] }));
    const res = await assign();
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'AUTOMATION_EXECUTE_REQUIRED' });
    expect(assignPolicyMock).not.toHaveBeenCalled();
  });

  it('assigning a policy that inherits one needs execute', async () => {
    getConfigPolicyMock.mockResolvedValue(policy({ parentPolicyId: 'parent', parentPolicy: { id: 'parent', featureLinks: [RUNS] } }));
    const res = await assign();
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'AUTOMATION_EXECUTE_REQUIRED' });
    expect(assignPolicyMock).not.toHaveBeenCalled();
  });

  it('an unresolvable parent fails closed', async () => {
    getConfigPolicyMock.mockResolvedValue(policy({ parentPolicyId: 'parent', parentPolicy: null }));
    expect((await assign()).status).toBe(403);
    expect(assignPolicyMock).not.toHaveBeenCalled();
  });

  it('with execute but no MFA the gate itself refuses', async () => {
    permState.permissions = EXECUTE;
    mfaState.satisfied = false;
    getConfigPolicyMock.mockResolvedValue(policy({ featureLinks: [RUNS] }));
    const res = await assign();
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'MFA_REQUIRED' });
    expect(assignPolicyMock).not.toHaveBeenCalled();
  });

  it('with execute and MFA it passes, own or inherited', async () => {
    permState.permissions = EXECUTE;
    getConfigPolicyMock.mockResolvedValue(policy({ featureLinks: [RUNS] }));
    expect((await assign()).status).toBe(201);
    getConfigPolicyMock.mockResolvedValue(policy({ parentPolicyId: 'parent', parentPolicy: { id: 'parent', featureLinks: [RUNS] } }));
    expect((await assign()).status).toBe(201);
  });

  it('a disabled, notify-only or absent automation, own or inherited, needs only devices:write', async () => {
    for (const featureLinks of [[automation([command], { enabled: false })], [automation([notify])], []]) {
      getConfigPolicyMock.mockResolvedValue(policy({ featureLinks }));
      expect((await assign()).status).toBe(201);
      getConfigPolicyMock.mockResolvedValue(policy({ parentPolicyId: 'parent', parentPolicy: { id: 'parent', featureLinks } }));
      expect((await assign()).status).toBe(201);
    }
  });
});
