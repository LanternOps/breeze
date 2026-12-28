import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';

// Strix finding (round 2) on #13626 — two policy-level doors to a stored
// device-acting automation: creating a child of a parent that runs one (the
// child inherits the link whole), and setting status active on a policy that
// runs one (the worker skips inactive policies). Both widen which devices run
// it, so both need devices:execute + MFA, like the link write itself.

const {
  createConfigPolicyMock,
  parentPolicyRunsDeviceActingAutomationMock,
  getConfigPolicyMock,
  updateConfigPolicyMock,
  mfaState,
  permState,
} = vi.hoisted(() => ({
  createConfigPolicyMock: vi.fn(),
  parentPolicyRunsDeviceActingAutomationMock: vi.fn(),
  getConfigPolicyMock: vi.fn(),
  updateConfigPolicyMock: vi.fn(),
  mfaState: { satisfied: true },
  permState: { permissions: { permissions: [{ resource: '*', action: '*' }] } as any },
}));

vi.mock('../../services/configurationPolicy', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../services/configurationPolicy')>();
  return {
    ...original,
    createConfigPolicy: createConfigPolicyMock,
    parentPolicyEnablesHpCmslCollection: vi.fn(async () => false),
    parentPolicyArmsOemUpdates: vi.fn(async () => false),
    parentPolicyArmsPatchBitLocker: vi.fn(async () => false),
    parentPolicyRunsDeviceActingAutomation: parentPolicyRunsDeviceActingAutomationMock,
    // The security-agents and PAM doors run on the same create (crud.securityAgents.test.ts covers them).
    parentPolicyArmsSecurityAgents: vi.fn(async () => false),
    parentPolicyCarriesPamLink: vi.fn(async () => false),
    // The executable-rules door runs on the same create (crud.securityAgents.test.ts covers it).
    parentPolicyBringsExecutableRules: vi.fn(async () => false),
    // The parent is readable (W03a's parent read check is covered in crud.test.ts).
    readablePolicyIds: vi.fn(async (_auth: unknown, ids: readonly string[]) => [...ids]),
    getConfigPolicy: getConfigPolicyMock,
    updateConfigPolicy: updateConfigPolicyMock,
  };
});
vi.mock('../../db', () => ({
  db: { select: vi.fn(), insert: vi.fn(), update: vi.fn(), delete: vi.fn() },
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));
vi.mock('../../services/auditEvents', () => ({ writeRouteAudit: vi.fn() }));
vi.mock('../../services/remoteAccessPolicy', () => ({ invalidateRemoteAccessCache: vi.fn() }));
vi.mock('../../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => next()),
  requireScope: vi.fn(() => (c: any, next: any) => next()),
  requirePermission: vi.fn(() => (c: any, next: any) => next()),
  // Pass-through: the route-level MFA gate is covered in crud.test.ts. A
  // pass-through here makes the no-MFA cases prove the gate's own MFA check.
  requireMfa: vi.fn(() => async (_c: any, next: any) => next()),
  hasSatisfiedMfa: vi.fn(() => mfaState.satisfied),
}));

vi.mock('../../services/configPolicyAutomaticUninstall', () => ({
  softwarePolicyUninstallsInForce: vi.fn(async () => false),
  parentPolicyBringsAutomaticUninstall: vi.fn(async () => false),
}));

import { crudRoutes } from './crud';

const ORG_ID = '11111111-1111-1111-1111-111111111111';
const POLICY_ID = '22222222-2222-2222-2222-222222222222';
const PARENT_ID = '44444444-4444-4444-4444-444444444444';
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
      token: { scope: 'organization', mfa: true },
      accessibleOrgIds: [ORG_ID],
      canAccessOrg: (o: string) => o === ORG_ID,
      orgCondition: () => undefined,
    } as any);
    c.set('permissions', permState.permissions);
    await next();
  });
  app.route('/', crudRoutes);
  return app;
}

const command = { type: 'execute_command', command: 'whoami', shell: 'powershell' };
const notify = { type: 'send_notification', notificationChannelId: 'chan-1' };
const automation = (actions: unknown[], over: Record<string, unknown> = {}) => ({
  id: 'auto-link',
  featureType: 'automation',
  inlineSettings: { items: [{ name: 'A', enabled: true, triggerType: 'schedule', cronExpression: '0 2 * * *', actions, ...over }] },
});
const RUNS = automation([command]);

function createChild(body: Record<string, unknown> = { name: 'Child', parentPolicyId: PARENT_ID }) {
  return buildApp().request('/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function patchPolicy(body: Record<string, unknown>) {
  return buildApp().request(`/${POLICY_ID}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

const stored = (over: Record<string, unknown>) => ({
  id: POLICY_ID, orgId: ORG_ID, partnerId: null, name: 'P', status: 'inactive',
  parentPolicyId: null, parentPolicy: null, featureLinks: [], ...over,
});

describe('POST / — device-acting automation create-with-parent gate (#13622)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mfaState.satisfied = true;
    permState.permissions = WRITE_ONLY;
    createConfigPolicyMock.mockResolvedValue({ id: POLICY_ID, name: 'Child', orgId: ORG_ID, parentPolicyId: PARENT_ID });
  });

  it('creating a child of a parent that runs one needs execute', async () => {
    parentPolicyRunsDeviceActingAutomationMock.mockResolvedValue(true);
    const res = await createChild();
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'AUTOMATION_EXECUTE_REQUIRED' });
    expect(parentPolicyRunsDeviceActingAutomationMock).toHaveBeenCalledWith(PARENT_ID);
    expect(createConfigPolicyMock).not.toHaveBeenCalled();
  });

  it('with execute but no MFA the gate itself refuses', async () => {
    permState.permissions = EXECUTE;
    mfaState.satisfied = false;
    parentPolicyRunsDeviceActingAutomationMock.mockResolvedValue(true);
    const res = await createChild();
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'MFA_REQUIRED' });
    expect(createConfigPolicyMock).not.toHaveBeenCalled();
  });

  it('with execute and MFA the child is created', async () => {
    permState.permissions = EXECUTE;
    parentPolicyRunsDeviceActingAutomationMock.mockResolvedValue(true);
    expect((await createChild()).status).toBe(201);
    expect(createConfigPolicyMock).toHaveBeenCalled();
  });

  it('a parent that runs none, or no parent at all, needs only devices:write', async () => {
    parentPolicyRunsDeviceActingAutomationMock.mockResolvedValue(false);
    expect((await createChild()).status).toBe(201);
    expect((await createChild({ name: 'Root' })).status).toBe(201);
    expect(parentPolicyRunsDeviceActingAutomationMock).toHaveBeenCalledTimes(1);
  });
});

describe('PATCH /:id — device-acting automation activation gate (#13622)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mfaState.satisfied = true;
    permState.permissions = WRITE_ONLY;
    updateConfigPolicyMock.mockResolvedValue({ id: POLICY_ID, name: 'P', orgId: ORG_ID, status: 'active' });
  });

  it('activating a policy whose own automation runs a command needs execute', async () => {
    getConfigPolicyMock.mockResolvedValue(stored({ featureLinks: [RUNS] }));
    const res = await patchPolicy({ status: 'active' });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'AUTOMATION_EXECUTE_REQUIRED' });
    expect(updateConfigPolicyMock).not.toHaveBeenCalled();
  });

  it('an inherited one counts; an unresolvable parent fails closed', async () => {
    getConfigPolicyMock.mockResolvedValue(stored({ parentPolicyId: PARENT_ID, parentPolicy: { id: PARENT_ID, featureLinks: [RUNS] } }));
    expect((await patchPolicy({ status: 'active' })).status).toBe(403);
    getConfigPolicyMock.mockResolvedValue(stored({ parentPolicyId: PARENT_ID, parentPolicy: null }));
    expect((await patchPolicy({ status: 'active' })).status).toBe(403);
    expect(updateConfigPolicyMock).not.toHaveBeenCalled();
  });

  it('with execute but no MFA the gate itself refuses', async () => {
    permState.permissions = EXECUTE;
    mfaState.satisfied = false;
    getConfigPolicyMock.mockResolvedValue(stored({ featureLinks: [RUNS] }));
    const res = await patchPolicy({ status: 'active' });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'MFA_REQUIRED' });
    expect(updateConfigPolicyMock).not.toHaveBeenCalled();
  });

  it('with execute and MFA the activation goes through', async () => {
    permState.permissions = EXECUTE;
    getConfigPolicyMock.mockResolvedValue(stored({ featureLinks: [RUNS] }));
    expect((await patchPolicy({ status: 'active' })).status).toBe(200);
    // The last two arguments carry the caller's code authority for the shared write path's own check.
    expect(updateConfigPolicyMock).toHaveBeenCalledWith(POLICY_ID, { status: 'active' }, expect.anything(), undefined, expect.anything());
  });

  it('a disabled, notify-only or absent automation, re-saving an active policy, deactivating or renaming is not gated', async () => {
    for (const featureLinks of [[automation([command], { enabled: false })], [automation([notify])], []]) {
      getConfigPolicyMock.mockResolvedValue(stored({ featureLinks }));
      expect((await patchPolicy({ status: 'active' })).status).toBe(200);
    }
    getConfigPolicyMock.mockResolvedValue(stored({ status: 'active', featureLinks: [RUNS] }));
    expect((await patchPolicy({ status: 'active' })).status).toBe(200);
    expect((await patchPolicy({ status: 'inactive' })).status).toBe(200);
    expect((await patchPolicy({ name: 'Renamed' })).status).toBe(200);
  });
});
