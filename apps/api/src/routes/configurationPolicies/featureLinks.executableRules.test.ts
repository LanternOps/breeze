import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

/**
 * A software_policy link names the software policy whose executable
 * allow/deny rules decide elevation requests on the devices the policy
 * reaches. A link write or override delete that makes such rules in force
 * where they were not needs pam.manage_policy + MFA.
 */
const {
  getConfigPolicyMock,
  addFeatureLinkMock,
  updateFeatureLinkMock,
  removeFeatureLinkMock,
  state,
  gates,
} = vi.hoisted(() => ({
  getConfigPolicyMock: vi.fn(),
  addFeatureLinkMock: vi.fn(),
  updateFeatureLinkMock: vi.fn(),
  removeFeatureLinkMock: vi.fn(),
  state: {
    permissions: [] as Array<{ resource: string; action: string }>,
    mfa: true,
    auth: {} as Record<string, unknown>,
  },
  // Which lane:category gates are open in this test's manifest.
  gates: { open: new Set<string>(['dell:driver', 'dell:application']) },
}));

vi.mock('../../services/configurationPolicy', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../services/configurationPolicy')>();
  return {
    ...original,
    getConfigPolicy: getConfigPolicyMock,
    addFeatureLink: addFeatureLinkMock,
    updateFeatureLink: updateFeatureLinkMock,
    removeFeatureLink: removeFeatureLinkMock,
    listFeatureLinks: vi.fn(),
    validateFeaturePolicyExists: vi.fn(async () => ({ valid: true })),
  };
});

vi.mock('../../services/oemUpdates/toolManifest', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../services/oemUpdates/toolManifest')>();
  return { ...original, isCategoryOpen: (lane: string, category: string) => gates.open.has(`${lane}:${category}`) };
});

vi.mock('../../services/auditEvents', () => ({
  writeRouteAudit: vi.fn(),
  requestLikeFromSnapshot: vi.fn(() => ({ req: { header: () => undefined } })),
}));

vi.mock('../../middleware/auth', () => ({
  authMiddleware: vi.fn((_c: any, next: any) => next()),
  requireScope: vi.fn(() => (_c: any, next: any) => next()),
  requirePermission: vi.fn(() => (_c: any, next: any) => next()),
  requireMfa: vi.fn(() => (_c: any, next: any) => next()),
  hasSatisfiedMfa: vi.fn((auth: any) => auth.token?.mfa === true),
}));

const { executableRulesInForceMock } = vi.hoisted(() => ({ executableRulesInForceMock: vi.fn() }));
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

import { featureLinkRoutes } from './featureLinks';

const ORG_ID = '11111111-1111-1111-1111-111111111111';
const POLICY_ID = '22222222-2222-2222-2222-222222222222';
const PARENT_ID = '55555555-5555-5555-5555-555555555555';
const LINK_ID = '44444444-4444-4444-4444-444444444444';
const PARTNER_ID = '99999999-9999-9999-9999-999999999999';

function buildApp() {
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('auth', {
      scope: 'organization',
      orgId: ORG_ID,
      partnerId: null,
      user: { id: 'user-1', email: 'test@example.com', name: 'Test User' },
      token: { scope: 'organization', mfa: state.mfa },
      accessibleOrgIds: [ORG_ID],
      canAccessOrg: (orgId: string) => orgId === ORG_ID,
      orgCondition: () => undefined,
      ...state.auth,
    } as any);
    c.set('permissions', { permissions: state.permissions, partnerId: null, orgId: ORG_ID, roleId: 'role-1', scope: 'organization' } as any);
    await next();
  });
  app.route('/', featureLinkRoutes);
  return app;
}

const SW_ARMED = '77777777-7777-7777-7777-777777777777';
const SW_PLAIN = '88888888-8888-8888-8888-888888888888';
const POLICY = { id: POLICY_ID, orgId: ORG_ID, partnerId: null, name: 'Policy', parentPolicyId: null, parentPolicy: null, featureLinks: [] as any[] };
const swLink = (id: string, featurePolicyId: string | null) => ({ id, featureType: 'software_policy', featurePolicyId, inlineSettings: null });
const EXECUTE = [{ resource: 'devices', action: 'write' }, { resource: 'devices', action: 'execute' }];
const PAM = [...EXECUTE, { resource: 'pam', action: 'manage_policy' }];

function post(app: Hono, featurePolicyId: string) {
  return app.request(`/${POLICY_ID}/features`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ featureType: 'software_policy', featurePolicyId }),
  });
}
function patch(app: Hono, featurePolicyId: string) {
  return app.request(`/${POLICY_ID}/features/${LINK_ID}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ featurePolicyId }),
  });
}
const del = (app: Hono) => app.request(`/${POLICY_ID}/features/${LINK_ID}`, { method: 'DELETE' });

describe('software_policy link writes that bring executable rules into force', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    state.permissions = EXECUTE;
    state.mfa = true;
    state.auth = {};
    app = buildApp();
    executableRulesInForceMock.mockImplementation(async (id: string) => id === SW_ARMED);
    addFeatureLinkMock.mockResolvedValue(swLink(LINK_ID, SW_ARMED));
    updateFeatureLinkMock.mockResolvedValue(swLink(LINK_ID, SW_ARMED));
    removeFeatureLinkMock.mockResolvedValue({ id: LINK_ID, featureType: 'software_policy' });
  });

  it('linking a software policy whose executable rules are in force needs pam.manage_policy', async () => {
    getConfigPolicyMock.mockResolvedValue(POLICY);
    const res = await post(app, SW_ARMED);
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('PAM_MANAGE_POLICY_REQUIRED');
    expect(addFeatureLinkMock).not.toHaveBeenCalled();
  });

  it('with pam.manage_policy and MFA the link is written; without MFA the gate refuses', async () => {
    getConfigPolicyMock.mockResolvedValue(POLICY);
    state.permissions = PAM;
    expect((await post(app, SW_ARMED)).status).toBe(201);
    state.mfa = false;
    app = buildApp();
    const res = await post(app, SW_ARMED);
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('MFA_REQUIRED');
  });

  it('linking a policy whose rules are not in force, or the one the parent already links, needs nothing more', async () => {
    getConfigPolicyMock.mockResolvedValue(POLICY);
    expect((await post(app, SW_PLAIN)).status).toBe(201);
    getConfigPolicyMock.mockResolvedValue({ ...POLICY, parentPolicyId: PARENT_ID, parentPolicy: { id: PARENT_ID, featureLinks: [swLink('p', SW_ARMED)] } });
    expect((await post(app, SW_ARMED)).status).toBe(201);
  });

  it('repointing a link at such a policy needs pam.manage_policy; keeping the same one does not', async () => {
    getConfigPolicyMock.mockResolvedValue({ ...POLICY, featureLinks: [swLink(LINK_ID, SW_PLAIN)] });
    const res = await patch(app, SW_ARMED);
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('PAM_MANAGE_POLICY_REQUIRED');
    expect(updateFeatureLinkMock).not.toHaveBeenCalled();
    getConfigPolicyMock.mockResolvedValue({ ...POLICY, featureLinks: [swLink(LINK_ID, SW_ARMED)] });
    expect((await patch(app, SW_ARMED)).status).toBe(200);
  });

  it('keeping the same reference is judged again against the link as the write locks it', async () => {
    // The route read SW_ARMED; by the time the write locks the row, another
    // editor has repointed it at SW_PLAIN, so this PATCH brings the rules in.
    getConfigPolicyMock.mockResolvedValue({ ...POLICY, featureLinks: [swLink(LINK_ID, SW_ARMED)] });
    updateFeatureLinkMock.mockImplementation(async (_linkId: string, _data: unknown, _id: string, _actor: unknown, _executor: unknown, options: any) => {
      options?.onLockedPrevious?.({ ...swLink(LINK_ID, SW_PLAIN), configPolicyId: POLICY_ID });
      return swLink(LINK_ID, SW_ARMED);
    });
    const res = await patch(app, SW_ARMED);
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('PAM_MANAGE_POLICY_REQUIRED');

    // Unchanged under the lock: nothing new comes into force.
    updateFeatureLinkMock.mockImplementation(async (_linkId: string, _data: unknown, _id: string, _actor: unknown, _executor: unknown, options: any) => {
      options?.onLockedPrevious?.({ ...swLink(LINK_ID, SW_ARMED), configPolicyId: POLICY_ID });
      return swLink(LINK_ID, SW_ARMED);
    });
    expect((await patch(app, SW_ARMED)).status).toBe(200);

    // With pam.manage_policy the changed lock does not matter.
    state.permissions = PAM;
    app = buildApp();
    updateFeatureLinkMock.mockImplementation(async (_linkId: string, _data: unknown, _id: string, _actor: unknown, _executor: unknown, options: any) => {
      options?.onLockedPrevious?.({ ...swLink(LINK_ID, SW_PLAIN), configPolicyId: POLICY_ID });
      return swLink(LINK_ID, SW_ARMED);
    });
    expect((await patch(app, SW_ARMED)).status).toBe(200);
  });

  it('deleting an override that reverts to a parent link with executable rules in force needs pam.manage_policy', async () => {
    const childOf = (parentPolicy: unknown) => ({
      ...POLICY, parentPolicyId: PARENT_ID, parentPolicy, featureLinks: [swLink(LINK_ID, SW_PLAIN)],
    });
    getConfigPolicyMock.mockResolvedValue(childOf({ id: PARENT_ID, featureLinks: [swLink('p', SW_ARMED)] }));
    const res = await del(app);
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('PAM_MANAGE_POLICY_REQUIRED');
    expect(removeFeatureLinkMock).not.toHaveBeenCalled();

    getConfigPolicyMock.mockResolvedValue(childOf(null));
    expect((await del(app)).status).toBe(403);

    getConfigPolicyMock.mockResolvedValue(childOf({ id: PARENT_ID, featureLinks: [swLink('p', SW_PLAIN)] }));
    expect((await del(app)).status).toBe(200);
    state.permissions = PAM;
    app = buildApp();
    getConfigPolicyMock.mockResolvedValue(childOf({ id: PARENT_ID, featureLinks: [swLink('p', SW_ARMED)] }));
    expect((await del(app)).status).toBe(200);
  });
});

describe('software_policy link writes that bring automatic uninstalls into force', () => {
  const WRITE = [{ resource: 'devices', action: 'write' }];
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    state.permissions = WRITE;
    state.mfa = true;
    state.auth = {};
    app = buildApp();
    executableRulesInForceMock.mockResolvedValue(false);
    changes.inForce.mockImplementation(async (id: string) => (id === SW_ARMED ? 'uninstall' : null));
    addFeatureLinkMock.mockResolvedValue(swLink(LINK_ID, SW_ARMED));
    updateFeatureLinkMock.mockResolvedValue(swLink(LINK_ID, SW_ARMED));
    removeFeatureLinkMock.mockResolvedValue({ id: LINK_ID, featureType: 'software_policy' });
  });

  async function needsExecute(
    send: (app: Hono) => Response | Promise<Response>, ok: number, write: ReturnType<typeof vi.fn>, code = 'ARM_REMOVE_EXECUTE_DENIED',
  ) {
    const denied = await send(app);
    expect(denied.status).toBe(403);
    expect((await denied.json()).code).toBe(code);
    state.permissions = EXECUTE;
    state.mfa = false;
    const noMfa = await send(buildApp());
    expect(noMfa.status).toBe(403);
    expect((await noMfa.json()).code).toBe('MFA_REQUIRED');
    expect(write).not.toHaveBeenCalled();
    state.mfa = true;
    expect((await send(buildApp())).status).toBe(ok);
    expect(write).toHaveBeenCalledTimes(1);
  }

  it('linking one needs devices.execute and MFA, for an organization and for a partner-wide policy', async () => {
    getConfigPolicyMock.mockResolvedValue(POLICY);
    await needsExecute((a) => post(a, SW_ARMED), 201, addFeatureLinkMock);

    vi.clearAllMocks();
    getConfigPolicyMock.mockResolvedValue({ ...POLICY, orgId: null, partnerId: PARTNER_ID });
    state.permissions = WRITE;
    state.auth = { scope: 'partner', orgId: null, partnerId: PARTNER_ID, partnerOrgAccess: 'all' };
    app = buildApp();
    await needsExecute((a) => post(a, SW_ARMED), 201, addFeatureLinkMock);
  });

  it('one that installs software by itself: linking, repointing and restoring it need the same, with the code for installs', async () => {
    const doors = [
      [POLICY, (a: Hono) => post(a, SW_ARMED), 201, addFeatureLinkMock],
      [{ ...POLICY, featureLinks: [swLink(LINK_ID, SW_PLAIN)] }, (a: Hono) => patch(a, SW_ARMED), 200, updateFeatureLinkMock],
      [{
        ...POLICY, parentPolicyId: PARENT_ID, parentPolicy: { id: PARENT_ID, featureLinks: [swLink('p', SW_ARMED)] },
        featureLinks: [swLink(LINK_ID, SW_PLAIN)],
      }, del, 200, removeFeatureLinkMock],
    ] as const;
    changes.inForce.mockImplementation(async (id: string) => (id === SW_ARMED ? 'install' : null));
    for (const [stored, send, ok, write] of doors) {
      getConfigPolicyMock.mockResolvedValue(stored);
      state.permissions = WRITE;
      app = buildApp();
      await needsExecute(send, ok, write, 'DEVICES_EXECUTE_REQUIRED');
    }
  });

  it('repointing a link at one needs it; keeping the same reference, or one that uninstalls nothing, does not', async () => {
    getConfigPolicyMock.mockResolvedValue({ ...POLICY, featureLinks: [swLink(LINK_ID, SW_PLAIN)] });
    await needsExecute((a) => patch(a, SW_ARMED), 200, updateFeatureLinkMock);
    state.permissions = WRITE;
    app = buildApp();
    getConfigPolicyMock.mockResolvedValue({ ...POLICY, featureLinks: [swLink(LINK_ID, SW_ARMED)] });
    expect((await patch(app, SW_ARMED)).status).toBe(200);
    expect((await patch(app, SW_PLAIN)).status).toBe(200);
  });

  it('keeping the same reference is judged again against the link as the write locks it', async () => {
    getConfigPolicyMock.mockResolvedValue({ ...POLICY, featureLinks: [swLink(LINK_ID, SW_ARMED)] });
    updateFeatureLinkMock.mockImplementation(async (_linkId: string, _data: unknown, _id: string, _actor: unknown, _executor: unknown, options: any) => {
      options?.onLockedPrevious?.({ ...swLink(LINK_ID, SW_PLAIN), configPolicyId: POLICY_ID });
      return swLink(LINK_ID, SW_ARMED);
    });
    for (const [change, code] of [['uninstall', 'ARM_REMOVE_EXECUTE_DENIED'], ['install', 'DEVICES_EXECUTE_REQUIRED']] as const) {
      changes.inForce.mockImplementation(async (id: string) => (id === SW_ARMED ? change : null));
      const res = await patch(app, SW_ARMED);
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe(code);
    }
    state.permissions = EXECUTE;
    expect((await patch(buildApp(), SW_ARMED)).status).toBe(200);
  });

  it('deleting an override that restores the parent\'s link to one needs it', async () => {
    const childOf = (parentPolicy: unknown) => ({
      ...POLICY, parentPolicyId: PARENT_ID, parentPolicy, featureLinks: [swLink(LINK_ID, SW_PLAIN)],
    });
    getConfigPolicyMock.mockResolvedValue(childOf({ id: PARENT_ID, featureLinks: [swLink('p', SW_ARMED)] }));
    await needsExecute(del, 200, removeFeatureLinkMock);
    state.permissions = WRITE;
    getConfigPolicyMock.mockResolvedValue(childOf({ id: PARENT_ID, featureLinks: [swLink('p', SW_PLAIN)] }));
    expect((await del(buildApp())).status).toBe(200);
  });
});
