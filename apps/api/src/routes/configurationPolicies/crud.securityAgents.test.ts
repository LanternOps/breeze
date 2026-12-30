import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';

// Security agents: two more doors that bring an enabled vendor into force on
// devices: creating a child of a parent whose security_agents link enables a
// vendor, and setting status active on a policy whose link in effect enables
// one. Both cause installs, so both need devices.execute + MFA, the same as
// writing the link.

const {
  createConfigPolicyMock,
  parentPolicyArmsSecurityAgentsMock,
  parentPolicyCarriesPamLinkMock,
  parentPolicyBringsExecutableRulesMock,
  getConfigPolicyMock,
  updateConfigPolicyMock,
  mfaState,
  authState,
  permState,
} = vi.hoisted(() => ({
  createConfigPolicyMock: vi.fn(),
  parentPolicyArmsSecurityAgentsMock: vi.fn(),
  parentPolicyCarriesPamLinkMock: vi.fn(async () => false),
  parentPolicyBringsExecutableRulesMock: vi.fn(async () => false),
  getConfigPolicyMock: vi.fn(),
  updateConfigPolicyMock: vi.fn(),
  mfaState: { satisfied: true },
  authState: { override: null as any },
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
    parentPolicyArmsSecurityAgents: parentPolicyArmsSecurityAgentsMock,
    parentPolicyCarriesPamLink: parentPolicyCarriesPamLinkMock,
    parentPolicyBringsExecutableRules: parentPolicyBringsExecutableRulesMock,
    // The automation door runs on the same create (crud.automationExecute.test.ts covers it).
    parentPolicyRunsDeviceActingAutomation: vi.fn(async () => false),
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
  // Route-level MFA stand-in; crud.test.ts exercises the real one.
  // Pass-through: the route-level MFA gate is covered elsewhere. A pass-through
  // here makes the no-MFA cases prove the oem_updates gate's own MFA check.
  requireMfa: vi.fn(() => async (_c: any, next: any) => next()),
  hasSatisfiedMfa: vi.fn(() => mfaState.satisfied),
}));

const { executableRulesInForceMock } = vi.hoisted(() => ({ executableRulesInForceMock: vi.fn(async () => false) }));
vi.mock('../../services/configPolicyExecutableRules', () => ({
  softwarePolicyExecutableRulesInForce: executableRulesInForceMock,
}));
// What a linked software policy does by itself (configPolicyAutomaticSoftwareChange.test.ts reads the rows).
const { changes } = vi.hoisted(() => ({
  changes: {
    inForce: vi.fn(async (_id: string): Promise<'uninstall' | 'install' | null> => null),
    policyLinks: vi.fn(async (_id: string): Promise<'uninstall' | 'install' | null> => null),
    parentBrings: vi.fn(async (_id: string): Promise<'uninstall' | 'install' | null> => null),
    listBrings: vi.fn(async (..._args: unknown[]): Promise<'uninstall' | 'install' | null> => null),
  },
}));
vi.mock('../../services/configPolicyAutomaticSoftwareChange', () => ({
  softwarePolicyChangeInForce: changes.inForce,
  policyEffectiveSoftwareChange: changes.policyLinks,
  parentPolicySoftwareChange: changes.parentBrings,
  defaultListLinkSoftwareChange: changes.listBrings,
}));

import { crudRoutes } from './crud';
import { HP_CMSL_EULA_ID } from '@breeze/shared/validators';

const ORG_ID = '11111111-1111-1111-1111-111111111111';
const POLICY_ID = '22222222-2222-2222-2222-222222222222';
const PARENT_ID = '44444444-4444-4444-4444-444444444444';
const WRITE_ONLY = { permissions: [{ resource: 'devices', action: 'write' }] } as any;
const EXECUTE = { permissions: [{ resource: 'devices', action: 'execute' }] } as any;

function buildApp() {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('auth', authState.override ?? {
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

const ENABLED = { version: 1, agents: [{ vendor: 'huntress', enabled: true }] };
const DISABLED = { version: 1, agents: [{ vendor: 'huntress', enabled: false }] };
const agents = (inlineSettings: unknown) => ({ id: 'agents-link', featureType: 'security_agents', inlineSettings });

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

describe('POST / — security agents create-with-parent gate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mfaState.satisfied = true;
    authState.override = null;
    permState.permissions = WRITE_ONLY;
    createConfigPolicyMock.mockResolvedValue({ id: POLICY_ID, name: 'Child', orgId: ORG_ID, parentPolicyId: PARENT_ID });
  });

  it('creating a child of a parent that enables a vendor needs execute', async () => {
    parentPolicyArmsSecurityAgentsMock.mockResolvedValue(true);
    const res = await createChild();
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'security_agents_execute_required' });
    expect(parentPolicyArmsSecurityAgentsMock).toHaveBeenCalledWith(PARENT_ID);
    expect(createConfigPolicyMock).not.toHaveBeenCalled();
  });

  it('with execute but no MFA the gate itself refuses', async () => {
    permState.permissions = EXECUTE;
    mfaState.satisfied = false;
    parentPolicyArmsSecurityAgentsMock.mockResolvedValue(true);
    const res = await createChild();
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'MFA_REQUIRED' });
    expect(createConfigPolicyMock).not.toHaveBeenCalled();
  });

  it('with execute and MFA the child is created', async () => {
    permState.permissions = EXECUTE;
    parentPolicyArmsSecurityAgentsMock.mockResolvedValue(true);
    expect((await createChild()).status).toBe(201);
  });

  it('a parent with no enabled vendor, or no parent, needs only devices.write', async () => {
    parentPolicyArmsSecurityAgentsMock.mockResolvedValue(false);
    expect((await createChild()).status).toBe(201);
    expect((await createChild({ name: 'Root' })).status).toBe(201);
  });
});

describe('PATCH /:id — security agents activation gate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mfaState.satisfied = true;
    authState.override = null;
    permState.permissions = WRITE_ONLY;
    updateConfigPolicyMock.mockResolvedValue({ id: POLICY_ID, name: 'P', orgId: ORG_ID, status: 'active' });
  });

  it('setting status active on a policy whose link enables a vendor needs execute', async () => {
    getConfigPolicyMock.mockResolvedValue(stored({ featureLinks: [agents(ENABLED)] }));
    const res = await patchPolicy({ status: 'active' });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'security_agents_execute_required' });
    expect(updateConfigPolicyMock).not.toHaveBeenCalled();
  });

  it('an enabled link inherited from the parent counts; an unresolvable parent fails closed', async () => {
    getConfigPolicyMock.mockResolvedValue(stored({ parentPolicyId: PARENT_ID, parentPolicy: { id: PARENT_ID, featureLinks: [agents(ENABLED)] } }));
    expect((await patchPolicy({ status: 'active' })).status).toBe(403);
    getConfigPolicyMock.mockResolvedValue(stored({ parentPolicyId: PARENT_ID, parentPolicy: null }));
    expect((await patchPolicy({ status: 'active' })).status).toBe(403);
    expect(updateConfigPolicyMock).not.toHaveBeenCalled();
  });

  it('with execute but no MFA the gate itself refuses', async () => {
    permState.permissions = EXECUTE;
    mfaState.satisfied = false;
    getConfigPolicyMock.mockResolvedValue(stored({ featureLinks: [agents(ENABLED)] }));
    const res = await patchPolicy({ status: 'active' });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'MFA_REQUIRED' });
  });

  it('with execute and MFA the activation goes through', async () => {
    permState.permissions = EXECUTE;
    getConfigPolicyMock.mockResolvedValue(stored({ featureLinks: [agents(ENABLED)] }));
    expect((await patchPolicy({ status: 'active' })).status).toBe(200);
  });

  it('no enabled vendor, an already active policy, deactivating or renaming is not gated', async () => {
    getConfigPolicyMock.mockResolvedValue(stored({ featureLinks: [agents(DISABLED)] }));
    expect((await patchPolicy({ status: 'active' })).status).toBe(200);
    getConfigPolicyMock.mockResolvedValue(stored({ status: 'active', featureLinks: [agents(ENABLED)] }));
    expect((await patchPolicy({ status: 'active' })).status).toBe(200);
    expect((await patchPolicy({ status: 'inactive' })).status).toBe(200);
    expect((await patchPolicy({ name: 'Renamed' })).status).toBe(200);
  });
});

describe('PATCH /:id — HP warranty collection activation gate', () => {
  const COLLECTING = {
    id: 'warranty-link',
    featureType: 'warranty',
    inlineSettings: {
      hpCmsl: { enabled: true, consent: { acceptedByUserId: 'user-1', acceptedAt: '2026-09-10T00:00:00.000Z', eulaId: HP_CMSL_EULA_ID } },
    },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mfaState.satisfied = true;
    authState.override = null;
    permState.permissions = WRITE_ONLY;
    updateConfigPolicyMock.mockResolvedValue({ id: POLICY_ID, name: 'P', orgId: ORG_ID, status: 'active' });
  });

  it('setting status active on a policy that collects needs execute', async () => {
    getConfigPolicyMock.mockResolvedValue(stored({ featureLinks: [COLLECTING] }));
    const res = await patchPolicy({ status: 'active' });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'HP_CMSL_EXECUTE_REQUIRED' });
    expect(updateConfigPolicyMock).not.toHaveBeenCalled();
  });

  it('with execute and MFA the activation goes through', async () => {
    permState.permissions = EXECUTE;
    getConfigPolicyMock.mockResolvedValue(stored({ featureLinks: [COLLECTING] }));
    expect((await patchPolicy({ status: 'active' })).status).toBe(200);
  });
});

describe('PATCH /:id — executable rules activation gate', () => {
  const SW_LINK = { id: 'sw-link', featureType: 'software_policy', featurePolicyId: '77777777-7777-7777-7777-777777777777' };
  const PAM_EXECUTE = { permissions: [{ resource: 'devices', action: 'execute' }, { resource: 'pam', action: 'manage_policy' }] } as any;
  
  beforeEach(() => {
    vi.clearAllMocks();
    mfaState.satisfied = true;
    authState.override = null;
    updateConfigPolicyMock.mockResolvedValue({ id: POLICY_ID, name: 'P', orgId: ORG_ID, status: 'active' });
    executableRulesInForceMock.mockResolvedValue(true);
  });

  it('activating a policy that links executable rules in force needs pam.manage_policy', async () => {
    permState.permissions = EXECUTE;
    getConfigPolicyMock.mockResolvedValue(stored({ featureLinks: [SW_LINK] }));
    const res = await patchPolicy({ status: 'active' });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'PAM_MANAGE_POLICY_REQUIRED' });
    expect(updateConfigPolicyMock).not.toHaveBeenCalled();
    permState.permissions = PAM_EXECUTE;
    expect((await patchPolicy({ status: 'active' })).status).toBe(200);
  });

  it('an already active policy, or deactivating, is not gated', async () => {
    permState.permissions = EXECUTE;
    getConfigPolicyMock.mockResolvedValue(stored({ status: 'active', featureLinks: [SW_LINK] }));
    expect((await patchPolicy({ status: 'active' })).status).toBe(200);
    expect((await patchPolicy({ status: 'inactive' })).status).toBe(200);
  });
});

// A child inherits its parent's software_policy link whole: creating one under a
// parent whose linked software policy has executable rules in force brings those
// rules to every device the child reaches.
describe('POST / — executable rules create-with-parent gate', () => {
  const PAM_WRITE = { permissions: [{ resource: 'devices', action: 'write' }, { resource: 'pam', action: 'manage_policy' }] } as any;

  beforeEach(() => {
    vi.clearAllMocks();
    mfaState.satisfied = true;
    authState.override = null;
    permState.permissions = WRITE_ONLY;
    parentPolicyArmsSecurityAgentsMock.mockResolvedValue(false);
    parentPolicyCarriesPamLinkMock.mockResolvedValue(false);
    parentPolicyBringsExecutableRulesMock.mockResolvedValue(false);
    createConfigPolicyMock.mockResolvedValue({ id: POLICY_ID, name: 'Child', orgId: ORG_ID, parentPolicyId: PARENT_ID });
  });

  it('creating a child of a parent whose software policy link brings executable rules needs pam.manage_policy', async () => {
    parentPolicyBringsExecutableRulesMock.mockResolvedValue(true);
    const res = await createChild();
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'PAM_MANAGE_POLICY_REQUIRED' });
    expect(parentPolicyBringsExecutableRulesMock).toHaveBeenCalledWith(PARENT_ID);
    expect(createConfigPolicyMock).not.toHaveBeenCalled();
  });

  it('needs MFA as well', async () => {
    parentPolicyBringsExecutableRulesMock.mockResolvedValue(true);
    permState.permissions = PAM_WRITE;
    mfaState.satisfied = false;
    const res = await createChild();
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'MFA_REQUIRED' });
    expect(createConfigPolicyMock).not.toHaveBeenCalled();
  });

  it('with pam.manage_policy and MFA the child is created; a parent without such a link needs only devices.write', async () => {
    parentPolicyBringsExecutableRulesMock.mockResolvedValue(true);
    permState.permissions = PAM_WRITE;
    expect((await createChild()).status).toBe(201);
    permState.permissions = WRITE_ONLY;
    parentPolicyBringsExecutableRulesMock.mockResolvedValue(false);
    expect((await createChild()).status).toBe(201);
  });
});

describe('a parent whose linked software policy uninstalls software by itself', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mfaState.satisfied = true;
    authState.override = null;
    parentPolicyArmsSecurityAgentsMock.mockResolvedValue(false);
    parentPolicyCarriesPamLinkMock.mockResolvedValue(false);
    parentPolicyBringsExecutableRulesMock.mockResolvedValue(false);
    createConfigPolicyMock.mockResolvedValue({ id: POLICY_ID, name: 'Child', orgId: ORG_ID, parentPolicyId: PARENT_ID });
    changes.parentBrings.mockResolvedValue('uninstall');
  });
  afterEach(() => { changes.parentBrings.mockReset().mockResolvedValue(null); });

  it('creating a child needs devices.execute and MFA', async () => {
    permState.permissions = WRITE_ONLY;
    let res = await createChild();
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'ARM_REMOVE_EXECUTE_DENIED' });
    permState.permissions = EXECUTE;
    mfaState.satisfied = false;
    res = await createChild();
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'MFA_REQUIRED' });
    expect(createConfigPolicyMock).not.toHaveBeenCalled();
    mfaState.satisfied = true;
    expect((await createChild()).status).toBe(201);
    expect(changes.parentBrings).toHaveBeenCalledWith(PARENT_ID);
  });
});

// A pam link decides whether elevation requests are captured on every device
// the policy reaches: creating a policy under a parent that carries one, or
// activating a policy that carries one, needs pam.manage_policy and MFA.
describe('pam link: create-with-parent and activation gates', () => {
  const PAM_LINK = { id: 'pam-link', featureType: 'pam', featurePolicyId: null, inlineSettings: { uacInterceptionEnabled: true } };
  const PAM_WRITE = { permissions: [{ resource: 'devices', action: 'write' }, { resource: 'pam', action: 'manage_policy' }] } as any;

  beforeEach(() => {
    vi.clearAllMocks();
    mfaState.satisfied = true;
    authState.override = null;
    permState.permissions = WRITE_ONLY;
    parentPolicyArmsSecurityAgentsMock.mockResolvedValue(false);
    parentPolicyCarriesPamLinkMock.mockResolvedValue(false);
    executableRulesInForceMock.mockResolvedValue(false);
    createConfigPolicyMock.mockResolvedValue({ id: POLICY_ID, name: 'Child', orgId: ORG_ID, parentPolicyId: PARENT_ID });
    updateConfigPolicyMock.mockResolvedValue({ id: POLICY_ID, name: 'P', orgId: ORG_ID, status: 'active' });
  });

  it('creating a child of a parent that carries a pam link without pam.manage_policy is refused', async () => {
    parentPolicyCarriesPamLinkMock.mockResolvedValue(true);
    const res = await createChild();
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'PAM_MANAGE_POLICY_REQUIRED' });
    expect(parentPolicyCarriesPamLinkMock).toHaveBeenCalledWith(PARENT_ID);
    expect(createConfigPolicyMock).not.toHaveBeenCalled();
  });

  it('with pam.manage_policy and MFA the child is created; a parent with no pam link needs only devices.write', async () => {
    parentPolicyCarriesPamLinkMock.mockResolvedValue(true);
    permState.permissions = PAM_WRITE;
    expect((await createChild()).status).toBe(201);
    permState.permissions = WRITE_ONLY;
    parentPolicyCarriesPamLinkMock.mockResolvedValue(false);
    expect((await createChild()).status).toBe(201);
  });

  it('activating a policy that carries a pam link (own or inherited) without pam.manage_policy is refused', async () => {
    getConfigPolicyMock.mockResolvedValue(stored({ featureLinks: [PAM_LINK] }));
    const res = await patchPolicy({ status: 'active' });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'PAM_MANAGE_POLICY_REQUIRED' });
    getConfigPolicyMock.mockResolvedValue(stored({ parentPolicyId: PARENT_ID, parentPolicy: { id: PARENT_ID, featureLinks: [PAM_LINK] } }));
    expect((await patchPolicy({ status: 'active' })).status).toBe(403);
    expect(updateConfigPolicyMock).not.toHaveBeenCalled();
  });

  it('with pam.manage_policy and MFA the activation goes through; a policy with no pam link is not gated', async () => {
    getConfigPolicyMock.mockResolvedValue(stored({ featureLinks: [PAM_LINK] }));
    permState.permissions = PAM_WRITE;
    expect((await patchPolicy({ status: 'active' })).status).toBe(200);
    permState.permissions = WRITE_ONLY;
    getConfigPolicyMock.mockResolvedValue(stored({ featureLinks: [] }));
    expect((await patchPolicy({ status: 'active' })).status).toBe(200);
  });
});
