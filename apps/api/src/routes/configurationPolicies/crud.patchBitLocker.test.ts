import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';

// #13202 — two more doors to BitLocker suspension before restarts: creating a
// child of a parent whose patch link has it on, and setting status active on a
// policy whose patch link in effect has it on. Both put it into effect, so
// both need devices.execute + MFA, like the vendor updates doors.

const {
  createConfigPolicyMock,
  parentPolicyArmsPatchBitLockerMock,
  getConfigPolicyMock,
  updateConfigPolicyMock,
  mfaState,
  permState,
} = vi.hoisted(() => ({
  createConfigPolicyMock: vi.fn(),
  parentPolicyArmsPatchBitLockerMock: vi.fn(),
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
    parentPolicyArmsPatchBitLocker: parentPolicyArmsPatchBitLockerMock,
    parentPolicyArmsSecurityAgents: vi.fn(async () => false),
    parentPolicyCarriesPamLink: vi.fn(async () => false),
    parentPolicyBringsExecutableRules: vi.fn(async () => false),
    parentPolicyRunsDeviceActingAutomation: vi.fn(async () => false),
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
  // Pass-through: the no-MFA cases prove the gate's own MFA check.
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

const patchLink = (rebootSuspendBitLocker: boolean) => ({
  id: 'patch-link', featureType: 'patch', inlineSettings: { rebootPolicy: 'always', rebootSuspendBitLocker },
});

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

describe('POST / — BitLocker suspension create-with-parent gate (#13202)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mfaState.satisfied = true;
    permState.permissions = WRITE_ONLY;
    createConfigPolicyMock.mockResolvedValue({ id: POLICY_ID, name: 'Child', orgId: ORG_ID, parentPolicyId: PARENT_ID });
  });

  it('creating a child of a parent whose patch link has it on needs devices.execute', async () => {
    parentPolicyArmsPatchBitLockerMock.mockResolvedValue(true);
    const res = await createChild();
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'patch_bitlocker_execute_required' });
    expect(parentPolicyArmsPatchBitLockerMock).toHaveBeenCalledWith(PARENT_ID);
    expect(createConfigPolicyMock).not.toHaveBeenCalled();
  });

  it('with devices.execute but no MFA it is refused by the gate itself', async () => {
    permState.permissions = EXECUTE;
    mfaState.satisfied = false;
    parentPolicyArmsPatchBitLockerMock.mockResolvedValue(true);
    const res = await createChild();
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'MFA_REQUIRED' });
    expect(createConfigPolicyMock).not.toHaveBeenCalled();
  });

  it('with devices.execute and MFA it passes', async () => {
    permState.permissions = EXECUTE;
    parentPolicyArmsPatchBitLockerMock.mockResolvedValue(true);
    expect((await createChild()).status).toBe(201);
  });

  it('a parent with it off, or no parent, needs only devices.write', async () => {
    parentPolicyArmsPatchBitLockerMock.mockResolvedValue(false);
    expect((await createChild()).status).toBe(201);
    expect((await createChild({ name: 'Root' })).status).toBe(201);
  });
});

describe('PATCH /:id — BitLocker suspension activation gate (#13202)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mfaState.satisfied = true;
    permState.permissions = WRITE_ONLY;
    updateConfigPolicyMock.mockResolvedValue({ id: POLICY_ID, name: 'P', orgId: ORG_ID, status: 'active' });
  });

  it('activating a policy whose patch link has it on needs devices.execute', async () => {
    getConfigPolicyMock.mockResolvedValue(stored({ featureLinks: [patchLink(true)] }));
    const res = await patchPolicy({ status: 'active' });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'patch_bitlocker_execute_required' });
    expect(updateConfigPolicyMock).not.toHaveBeenCalled();
  });

  it('an "on" inherited from the parent counts; an unresolvable parent fails closed', async () => {
    getConfigPolicyMock.mockResolvedValue(stored({ parentPolicyId: PARENT_ID, parentPolicy: { id: PARENT_ID, featureLinks: [patchLink(true)] } }));
    expect((await patchPolicy({ status: 'active' })).status).toBe(403);
    getConfigPolicyMock.mockResolvedValue(stored({ parentPolicyId: PARENT_ID, parentPolicy: null }));
    expect((await patchPolicy({ status: 'active' })).status).toBe(403);
    expect(updateConfigPolicyMock).not.toHaveBeenCalled();
  });

  it('with devices.execute but no MFA it is refused; with both it goes through', async () => {
    permState.permissions = EXECUTE;
    getConfigPolicyMock.mockResolvedValue(stored({ featureLinks: [patchLink(true)] }));
    mfaState.satisfied = false;
    const refused = await patchPolicy({ status: 'active' });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: 'MFA_REQUIRED' });
    mfaState.satisfied = true;
    expect((await patchPolicy({ status: 'active' })).status).toBe(200);
  });

  it('activating one with it off, re-saving an active one, deactivating or renaming is not gated', async () => {
    getConfigPolicyMock.mockResolvedValue(stored({ featureLinks: [patchLink(false)] }));
    expect((await patchPolicy({ status: 'active' })).status).toBe(200);
    getConfigPolicyMock.mockResolvedValue(stored({ status: 'active', featureLinks: [patchLink(true)] }));
    expect((await patchPolicy({ status: 'active' })).status).toBe(200);
    expect((await patchPolicy({ status: 'inactive' })).status).toBe(200);
    expect((await patchPolicy({ name: 'Renamed' })).status).toBe(200);
  });
});
